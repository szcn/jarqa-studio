import {
  DEVICE_BRIDGE_IPHONE_NOTE,
  DEVICE_BRIDGE_PARALLEL_NOTE,
  DEVICE_BRIDGE_SCREEN_NOTE,
  deviceBridgeText,
  type DeviceBridgeComputer,
  type DeviceBridgeView,
} from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { deviceBridgeApi } from '../api/deviceBridge';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { DEVICE_BRIDGE_REFRESH_MS, DeviceBridgeSettings } from './DeviceBridgeSettings';

const ID = 'ab12cd34-0000-4000-8000-000000000001';
const computer = (over: Partial<DeviceBridgeComputer> = {}): DeviceBridgeComputer => ({
  computerId: ID,
  computer: 'Deneme MacBook',
  os: 'macos',
  connected: true,
  busy: false,
  android: 'ready',
  ios: 'startable',
  starting: null,
  iphonePlugged: false,
  devices: [
    {
      id: 'emulator-5554',
      platform: 'android',
      kind: 'emulator',
      name: 'Pixel 8',
      osVersion: '15',
    },
    { id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16' },
  ],
  connectedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});
const view = (over: Partial<DeviceBridgeView> = {}): DeviceBridgeView => ({
  available: true,
  code: 'ready',
  message: deviceBridgeText('ready'),
  computers: [computer()],
  installMac: 'https://studio.example.test/api/device-bridge/install/mac',
  installWindows: 'https://studio.example.test/api/device-bridge/install/windows',
  ...over,
});
const none = () =>
  view({ code: 'not_connected', message: deviceBridgeText('not_connected'), computers: [] });

function mount() {
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <DeviceBridgeSettings />
    </ToastProvider>,
  );
  return userEvent.setup();
}
const text = (id: string) => screen.getByTestId(id).textContent ?? '';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DeviceBridgeSettings (K-379)', () => {
  it('renders nothing where the server offers no device bridge', async () => {
    const get = vi
      .spyOn(deviceBridgeApi, 'deviceBridge')
      .mockResolvedValue(view({ available: false, computers: [], installMac: null }));
    const { container } = render(<DeviceBridgeSettings />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('no computer yet: the server sentence as it is, where the command is, and the screen note', async () => {
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(none());
    mount();
    expect((await screen.findByTestId('device-bridge-message')).textContent).toBe(
      deviceBridgeText('not_connected'),
    );
    expect(screen.getByText(t('settings.deviceBridge.title'))).toBeTruthy();
    expect(text('device-bridge-empty')).toBe(t('settings.deviceBridge.empty'));
    expect(text('device-bridge-empty')).toContain(t('settings.mcpKey.title'));
    expect(text('device-bridge-screen-note')).toBe(DEVICE_BRIDGE_SCREEN_NOTE);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a connected computer: its name, the badge, its devices, and no iPhone note', async () => {
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(view());
    mount();
    const row = await screen.findByTestId('device-bridge-computer-' + ID);
    expect(text('device-bridge-message')).toBe(deviceBridgeText('ready'));
    expect(row.textContent).toContain('Deneme MacBook');
    expect(row.textContent).toContain(t('settings.deviceBridge.connected'));
    expect(row.textContent).not.toContain(t('settings.deviceBridge.notConnected'));
    expect(row.textContent).not.toContain(t('settings.deviceBridge.busy'));
    const android = text('device-bridge-device-emulator-5554');
    for (const part of [
      'Pixel 8',
      t('settings.deviceBridge.platform.android'),
      t('settings.deviceBridge.kind.emulator'),
      '15',
    ])
      expect(android).toContain(part);
    const ios = text('device-bridge-device-SIM-1');
    for (const part of [
      'iPhone 16',
      t('settings.deviceBridge.platform.ios'),
      t('settings.deviceBridge.kind.simulator'),
    ])
      expect(ios).toContain(part);
    expect(screen.queryByTestId('device-bridge-iphone-' + ID)).toBeNull();
    expect(screen.queryByTestId('device-bridge-empty')).toBeNull();
    expect(text('device-bridge-screen-note')).toBe(DEVICE_BRIDGE_SCREEN_NOTE);
    expect(
      screen.getByRole('button', {
        name: t('settings.deviceBridge.disconnectNamed', { computer: 'Deneme MacBook' }),
      }).textContent,
    ).toBe(t('settings.deviceBridge.disconnect'));
  });

  it('a running test and a plugged iPhone are said; the note is the contract sentence', async () => {
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(
      view({ computers: [computer({ busy: true, iphonePlugged: true })] }),
    );
    mount();
    const row = await screen.findByTestId('device-bridge-computer-' + ID);
    expect(row.textContent).toContain(t('settings.deviceBridge.busy'));
    expect(text('device-bridge-iphone-' + ID)).toBe(DEVICE_BRIDGE_IPHONE_NOTE);
  });

  it('K-466: each platform with a test is named; an old bridge says what to do about it', async () => {
    const get = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(
      view({
        computers: [computer({ busy: true, busyPlatforms: ['android', 'ios'], parallel: true })],
      }),
    );
    mount();
    const row = await screen.findByTestId('device-bridge-computer-' + ID);
    expect(row.textContent).toContain(t('settings.deviceBridge.busyOn.android'));
    expect(row.textContent).toContain(t('settings.deviceBridge.busyOn.ios'));
    expect(within(row).queryByText(t('settings.deviceBridge.busy'))).toBeNull();
    expect(screen.queryByTestId('device-bridge-parallel-' + ID)).toBeNull();

    // Before the run has its device the platform is not known.
    get.mockResolvedValue(
      view({
        computers: [computer({ busy: true, busyPlatforms: [], parallelAfterUpdate: true })],
      }),
    );
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(row.textContent).toContain(t('settings.deviceBridge.busy')));
    expect(text('device-bridge-parallel-' + ID)).toBe(DEVICE_BRIDGE_PARALLEL_NOTE);
  });

  it('a computer that is not connected: the badge says so and there is nothing to cut', async () => {
    const message = deviceBridgeText('disconnected', { computer: 'Deneme MacBook' });
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(
      view({
        code: 'disconnected',
        message,
        computers: [computer({ connected: false, devices: [], android: null, ios: null })],
      }),
    );
    mount();
    const row = await screen.findByTestId('device-bridge-computer-' + ID);
    expect(text('device-bridge-message')).toBe(message);
    expect(row.textContent).toContain(t('settings.deviceBridge.notConnected'));
    expect(row.textContent).toContain(t('settings.deviceBridge.noDevices'));
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('device-bridge-cut-' + ID)).toBeNull();
  });

  it('"Bağlantıyı kes": DELETE for that computer, then the view is read again', async () => {
    const get = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(view());
    const cut = vi.spyOn(deviceBridgeApi, 'disconnectComputer').mockResolvedValue(undefined);
    const user = mount();
    const button = await screen.findByTestId('device-bridge-cut-' + ID);
    get.mockResolvedValue(none());
    await user.click(button);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(cut).toHaveBeenCalledWith(ID);
    expect(await screen.findByTestId('device-bridge-empty')).toBeTruthy();
    expect(text('device-bridge-message')).toBe(deviceBridgeText('not_connected'));
    expect(
      (await screen.findAllByText(t('settings.deviceBridge.disconnected'))).length,
    ).toBeGreaterThan(0);
  });

  it('a refused cut says so with the server reason, and still reads the view again', async () => {
    const get = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(view());
    vi.spyOn(deviceBridgeApi, 'disconnectComputer').mockRejectedValue(
      new ApiClientError('api', 'Bu bilgisayar bağlı değil.', { status: 404 }),
    );
    const user = mount();
    await user.click(await screen.findByTestId('device-bridge-cut-' + ID));
    expect(
      (await screen.findAllByText(t('settings.deviceBridge.disconnectFailed'))).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('Bu bilgisayar bağlı değil.').length).toBeGreaterThan(0);
    expect(screen.queryByText(t('settings.deviceBridge.disconnected'))).toBeNull();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it('reads again every ten seconds while visible, not while hidden, and on return', async () => {
    vi.useFakeTimers();
    const get = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(view());
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const { unmount } = render(<DeviceBridgeSettings />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(get).toHaveBeenCalledTimes(1);
    expect(DEVICE_BRIDGE_REFRESH_MS).toBe(10_000);
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_BRIDGE_REFRESH_MS));
    expect(get).toHaveBeenCalledTimes(2);

    visibility = 'hidden';
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_BRIDGE_REFRESH_MS * 3));
    expect(get).toHaveBeenCalledTimes(2);

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(get).toHaveBeenCalledTimes(3);

    unmount();
    await vi.advanceTimersByTimeAsync(DEVICE_BRIDGE_REFRESH_MS * 2);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
