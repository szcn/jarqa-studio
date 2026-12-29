import type { AndroidConnectResult, AndroidDevicesStatus } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { devicesApi } from '../api/devices';
import { ToastProvider } from '../ds';
import { t } from '../i18n';
import { AndroidDeviceSettings } from './AndroidDeviceSettings';

const NETS = ['10.20.0.0/16'];
const status = (devices: AndroidDevicesStatus['devices'] = []): AndroidDevicesStatus => ({
  available: true,
  allowedNets: NETS,
  devices,
});
const phone = (state: 'device' | 'unauthorized') => ({
  id: '10.20.3.4:5555',
  state,
  model: state === 'device' ? 'Pixel 7' : null,
  network: true,
});
const result = (
  outcome: AndroidConnectResult['outcome'],
  devices: AndroidDevicesStatus['devices'],
  detail: string | null = null,
): AndroidConnectResult => ({ ...status(devices), outcome, detail });

function mount() {
  render(
    <ToastProvider closeLabel={t('common.close')}>
      <AndroidDeviceSettings />
    </ToastProvider>,
  );
  return userEvent.setup();
}
const text = (id: string) => screen.getByTestId(id).textContent ?? '';

afterEach(() => vi.restoreAllMocks());

describe('AndroidDeviceSettings (K-372)', () => {
  it('renders nothing where devices cannot be connected from here', async () => {
    const get = vi
      .spyOn(devicesApi, 'android')
      .mockResolvedValue({ available: false, allowedNets: [], devices: [] });
    const { container } = render(<AndroidDeviceSettings />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('connects a device by address and lists it; shows the allowed networks', async () => {
    vi.spyOn(devicesApi, 'android').mockResolvedValue(status());
    const connect = vi
      .spyOn(devicesApi, 'connectAndroid')
      .mockResolvedValue(result('connected', [phone('device')]));
    const user = mount();
    expect(await screen.findByTestId('android-empty')).toBeTruthy();
    expect(text('android-nets')).toContain('10.20.0.0/16');
    await user.type(screen.getByTestId('android-address'), '10.20.3.4:5555');
    await user.click(screen.getByTestId('android-connect'));
    expect(connect).toHaveBeenCalledWith({ address: '10.20.3.4:5555' });
    const row = await screen.findByTestId('android-device-10.20.3.4:5555');
    expect(row.textContent).toContain('Pixel 7');
    expect(row.textContent).toContain(t('settings.android.state.device'));
    expect((screen.getByTestId('android-address') as HTMLInputElement).value).toBe('');
  });

  it('waiting for approval on the phone: says so, and "Yenile" reads the list again', async () => {
    const get = vi.spyOn(devicesApi, 'android').mockResolvedValue(status());
    vi.spyOn(devicesApi, 'connectAndroid').mockResolvedValue(
      result('unauthorized', [phone('unauthorized')]),
    );
    const user = mount();
    await user.type(await screen.findByTestId('android-address'), '10.20.3.4:5555');
    await user.click(screen.getByTestId('android-connect'));
    expect((await screen.findByTestId('android-note')).textContent).toContain(
      t('settings.android.unauthorized'),
    );
    get.mockResolvedValue(status([phone('device')]));
    await user.click(screen.getByTestId('android-refresh'));
    await waitFor(() =>
      expect(text('android-device-10.20.3.4:5555')).toContain(t('settings.android.state.device')),
    );
  });

  it('a refused address and a failed connection show the reason; a network device can be dropped', async () => {
    vi.spyOn(devicesApi, 'android').mockResolvedValue(status([phone('device')]));
    const connect = vi.spyOn(devicesApi, 'connectAndroid').mockRejectedValue(
      new ApiClientError('api', 'reddedildi', {
        status: 400,
        details: [{ path: 'body.address', message: 'not_allowed' }],
      }),
    );
    const drop = vi.spyOn(devicesApi, 'disconnectAndroid').mockResolvedValue(status());
    const user = mount();
    await user.type(await screen.findByTestId('android-address'), '8.8.8.8:5555');
    await user.click(screen.getByTestId('android-connect'));
    expect(await screen.findByText(t('settings.android.err.not_allowed'))).toBeTruthy();
    connect.mockResolvedValue(
      result('failed', [phone('device')], 'failed to connect: Connection refused'),
    );
    await user.clear(screen.getByTestId('android-address'));
    await user.type(screen.getByTestId('android-address'), '10.20.9.9:5555');
    await user.click(screen.getByTestId('android-connect'));
    expect((await screen.findByTestId('android-note')).textContent).toContain('Connection refused');
    await user.click(screen.getByTestId('android-drop-10.20.3.4:5555'));
    expect(drop).toHaveBeenCalledWith({ address: '10.20.3.4:5555' });
    expect(await screen.findByTestId('android-empty')).toBeTruthy();
  });
});
