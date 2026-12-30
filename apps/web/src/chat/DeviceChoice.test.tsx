import {
  deviceBridgeText,
  type DeviceBridgeComputer,
  type DeviceBridgeDevice,
  type DeviceBridgeView,
  type TestApp,
} from '@studio/contracts';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceBridgeApi } from '../api/deviceBridge';
import { testAppsApi } from '../api/testApps';
import { t } from '../i18n';
import { DeviceChoiceControl, useDeviceChoice } from './DeviceChoice';

const MAC = 'ab12cd34-0000-4000-8000-000000000001';
const PC = 'ab12cd34-0000-4000-8000-000000000002';
const pixel: DeviceBridgeDevice = {
  id: 'emulator-5554',
  platform: 'android',
  kind: 'emulator',
  name: 'Pixel 8',
  osVersion: '15',
};
const iphone: DeviceBridgeDevice = {
  id: 'SIM-1',
  platform: 'ios',
  kind: 'simulator',
  name: 'iPhone 16',
};
const phone: DeviceBridgeDevice = {
  id: 'R58N',
  platform: 'android',
  kind: 'phone',
  name: 'Galaxy',
};

const computer = (over: Partial<DeviceBridgeComputer> = {}): DeviceBridgeComputer => ({
  computerId: MAC,
  computer: 'Deneme MacBook',
  os: 'macos',
  connected: true,
  busy: false,
  android: 'ready',
  ios: 'startable',
  starting: null,
  iphonePlugged: false,
  devices: [pixel],
  connectedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});
const pc = (over: Partial<DeviceBridgeComputer> = {}) =>
  computer({ computerId: PC, computer: 'Deneme PC', os: 'windows', devices: [phone], ...over });

const view = (computers: DeviceBridgeComputer[], available = true): DeviceBridgeView => ({
  available,
  code: 'ready',
  message: deviceBridgeText('ready'),
  computers,
  installMac: null,
  installWindows: null,
});

const app = (over: Partial<TestApp> = {}): TestApp => ({
  id: 'app-1',
  platform: 'android',
  fileName: 'deneme-test.apk',
  name: 'Deneme Uygulaması',
  package: 'com.example.deneme',
  version: '4.2.1',
  build: '902',
  sizeBytes: 48_300_000,
  sha256: 'a'.repeat(64),
  uploadedBy: null,
  uploadedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});
const iosApp = app({
  id: 'app-2',
  platform: 'ios',
  fileName: 'Deneme.zip',
  version: '4.2.0',
  build: '880',
});

const iosOld = app({
  id: 'app-3',
  platform: 'ios',
  fileName: 'Deneme-eski.zip',
  version: '4.1.0',
  build: '870',
});
const androidOld = app({
  id: 'app-4',
  fileName: 'deneme-eski.apk',
  version: '4.1.9',
  build: '860',
});

function Harness({ active = true }: { active?: boolean }) {
  const state = useDeviceChoice(active);
  return (
    <>
      <DeviceChoiceControl state={state} />
      <output data-testid="choice">{JSON.stringify(state.choice ?? null)}</output>
      <button type="button" onClick={state.clear}>
        started
      </button>
    </>
  );
}

function serve(
  computers: DeviceBridgeComputer[] | Error,
  apps: TestApp[] | Error = [],
  available = true,
) {
  const bridge = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockImplementation(async () => {
    if (computers instanceof Error) throw computers;
    return view(computers, available);
  });
  const list = vi.spyOn(testAppsApi, 'list').mockImplementation(async () => {
    if (apps instanceof Error) throw apps;
    return { items: apps };
  });
  return { bridge, list };
}

/** Lets both answers (or a failure) land in the component. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function mount(...args: Parameters<typeof serve>) {
  const spies = serve(...args);
  const utils = render(<Harness />);
  await waitFor(() => expect(spies.bridge).toHaveBeenCalled());
  await settle();
  return { ...spies, ...utils, user: userEvent.setup() };
}

const choice = () => JSON.parse(screen.getByTestId('choice').textContent ?? 'null') as unknown;
const control = () => screen.queryByTestId('device-choice');
const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByTestId('device-choice-toggle'));
  return screen.findByTestId('device-choice-panel');
};
const pick = async (
  user: ReturnType<typeof userEvent.setup>,
  field: string,
  name: string | RegExp,
) => {
  await user.click(screen.getByTestId(`device-choice-${field}`));
  await user.click(await screen.findByRole('option', { name }));
};

/** What the app select offers right now; the list is closed again. */
const appOptions = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByTestId('device-choice-app'));
  const options = (await screen.findAllByRole('option')).map((option) => option.textContent);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('option')).toBeNull());
  return options;
};

afterEach(() => vi.restoreAllMocks());

describe('the manual device choice of a new conversation (K-391)', () => {
  it('is not drawn on an installation without a bridge, and the test apps are not asked for', async () => {
    const { bridge, list } = await mount([], [app(), iosApp], false);
    expect(bridge).toHaveBeenCalledExactlyOnceWith();
    expect(control()).toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(choice()).toBeNull();
  });

  it('is not drawn when there is nothing to pick: one computer, one device, one app or none', async () => {
    const first = await mount([computer()], [app()]);
    await waitFor(() => expect(first.list).toHaveBeenCalled());
    await settle();
    expect(control()).toBeNull();
    first.unmount();
    vi.restoreAllMocks();

    const second = await mount([computer(), pc({ connected: false })], []);
    await waitFor(() => expect(second.list).toHaveBeenCalled());
    await settle();
    // A computer that is not connected is not a choice.
    expect(control()).toBeNull();
    expect(choice()).toBeNull();
    second.unmount();
    vi.restoreAllMocks();

    // Düzeltme 8: the only device is an Android one, and one Android app is uploaded. The
    // iPhone build beside it cannot go on that device, so there is nothing to pick.
    const third = await mount([computer()], [app(), iosApp]);
    await waitFor(() => expect(third.list).toHaveBeenCalled());
    await settle();
    expect(control()).toBeNull();
    expect(choice()).toBeNull();
  });

  it('is not drawn when a read fails, and nothing is said', async () => {
    const lost = await mount(new Error('network'), [app(), iosApp]);
    await settle();
    expect(control()).toBeNull();
    lost.unmount();
    vi.restoreAllMocks();
    const half = await mount([computer({ devices: [pixel, iphone] })], new Error('network'));
    await waitFor(() => expect(half.list).toHaveBeenCalled());
    await settle();
    expect(control()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('two connected computers: collapsed at first; the computer is picked before anything else', async () => {
    const { user, bridge } = await mount(
      [computer({ devices: [pixel, iphone] }), pc()],
      [app(), iosApp, androidOld, iosOld],
    );
    const toggle = await screen.findByTestId('device-choice-toggle');
    expect(toggle.textContent).toBe('Cihaz seçimi');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('device-choice-panel')).toBeNull();

    const panel = await open(user);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    // Opening reads the lists again.
    expect(bridge).toHaveBeenCalledTimes(2);
    const computerSelect = screen.getByRole('combobox', { name: t('chat.deviceChoice.computer') });
    expect(computerSelect).toBe(screen.getByTestId('device-choice-computer'));
    expect(computerSelect.textContent).toContain('Studio seçsin');
    // No computer yet: no device list, the app pick is held back and one line says why.
    expect(screen.queryByTestId('device-choice-device')).toBeNull();
    expect(screen.getByTestId('device-choice-app').hasAttribute('data-disabled')).toBe(true);
    expect(screen.getByTestId('device-choice-helper').textContent).toBe(
      t('chat.deviceChoice.computerFirst'),
    );
    expect(choice()).toBeNull();

    await pick(user, 'computer', 'Deneme MacBook');
    expect(choice()).toEqual({ computerId: MAC });
    expect(screen.queryByTestId('device-choice-helper')).toBeNull();
    expect(screen.getByTestId('device-choice-app').hasAttribute('data-disabled')).toBe(false);
    expect(toggle.textContent).toContain(t('chat.deviceChoice.manual'));

    await pick(user, 'device', /iPhone 16/);
    await pick(user, 'app', /4\.2\.0/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'SIM-1', appIds: ['app-2'] });

    // The other computer has other devices: the device pick does not carry over; it lists one
    // device, so there is no device select. That device is an Android phone: the iPhone app
    // picked for the simulator does not fit it and is dropped.
    await pick(user, 'computer', 'Deneme PC');
    expect(choice()).toEqual({ computerId: PC });
    expect(screen.queryByTestId('device-choice-device')).toBeNull();
    expect(screen.getByTestId('device-choice-app').textContent).toContain('Studio seçsin');
    expect(await appOptions(user)).toEqual([
      'Studio seçsin',
      'Deneme Uygulaması · Android · 4.2.1 (902)',
      'Deneme Uygulaması · Android · 4.1.9 (860)',
    ]);
  });

  it('one computer with two devices: the device pick is sent with that computer', async () => {
    const { user } = await mount([computer({ devices: [pixel, iphone] })], [app()]);
    await open(user);
    expect(screen.queryByTestId('device-choice-computer')).toBeNull();
    expect(screen.queryByTestId('device-choice-app')).toBeNull();
    expect(screen.queryByTestId('device-choice-helper')).toBeNull();
    expect(screen.getByRole('combobox', { name: t('chat.deviceChoice.device') })).toBeTruthy();
    expect(choice()).toBeNull();
    await user.click(screen.getByTestId('device-choice-device'));
    const options = (await screen.findAllByRole('option')).map((option) => option.textContent);
    expect(options).toEqual([
      'Studio seçsin',
      'Pixel 8 · Android · Emülatör · 15',
      'iPhone 16 · iOS · Simülatör',
    ]);
    await user.click(screen.getByRole('option', { name: /Pixel 8/ }));
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'emulator-5554' });
  });

  it('two test apps: name, platform, version and build; the pick is sent with the only computer', async () => {
    // Two devices and none picked: which platform the test runs on is not known, so every app
    // is listed.
    const { user } = await mount([computer({ devices: [pixel, iphone] })], [app(), iosApp]);
    await open(user);
    expect(screen.queryByTestId('device-choice-computer')).toBeNull();
    expect(screen.getByRole('combobox', { name: t('chat.deviceChoice.app') })).toBeTruthy();
    await user.click(screen.getByTestId('device-choice-app'));
    const options = (await screen.findAllByRole('option')).map((option) => option.textContent);
    expect(options).toEqual([
      'Studio seçsin',
      'Deneme Uygulaması · Android · 4.2.1 (902)',
      'Deneme Uygulaması · iPhone simülatörü · 4.2.0 (880)',
    ]);
    await user.click(screen.getByRole('option', { name: /4\.2\.1/ }));
    expect(choice()).toEqual({ computerId: MAC, appIds: ['app-1'] });
  });

  it('the only device decides the platform: only its apps are listed (Düzeltme 8)', async () => {
    const { user } = await mount([computer()], [app(), iosApp, androidOld, iosOld]);
    await open(user);
    expect(screen.queryByTestId('device-choice-device')).toBeNull();
    expect(await appOptions(user)).toEqual([
      'Studio seçsin',
      'Deneme Uygulaması · Android · 4.2.1 (902)',
      'Deneme Uygulaması · Android · 4.1.9 (860)',
    ]);
    await pick(user, 'app', /4\.1\.9/);
    expect(choice()).toEqual({ computerId: MAC, appIds: ['app-4'] });
  });

  it('the picked device decides the platform; an app that no longer fits is dropped (Düzeltme 8)', async () => {
    const { user } = await mount(
      [computer({ devices: [pixel, iphone] })],
      [app(), iosApp, androidOld, iosOld],
    );
    await open(user);
    expect((await appOptions(user)).length).toBe(5);
    await pick(user, 'device', /Pixel 8/);
    expect(await appOptions(user)).toEqual([
      'Studio seçsin',
      'Deneme Uygulaması · Android · 4.2.1 (902)',
      'Deneme Uygulaması · Android · 4.1.9 (860)',
    ]);
    await pick(user, 'app', /4\.2\.1/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'emulator-5554', appIds: ['app-1'] });

    // Another device of the same platform would keep the pick; the simulator does not.
    await pick(user, 'device', /iPhone 16/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'SIM-1' });
    expect(screen.getByTestId('device-choice-app').textContent).toContain('Studio seçsin');
    expect(await appOptions(user)).toEqual([
      'Studio seçsin',
      'Deneme Uygulaması · iPhone simülatörü · 4.2.0 (880)',
      'Deneme Uygulaması · iPhone simülatörü · 4.1.0 (870)',
    ]);
    // Back on the Android device the dropped pick does not come back by itself.
    await pick(user, 'device', /Pixel 8/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'emulator-5554' });
    // With the device left to Studio again, every app is listed and a pick stays.
    await pick(user, 'app', /4\.1\.9/);
    await pick(user, 'device', 'Studio seçsin');
    expect(choice()).toEqual({ computerId: MAC, appIds: ['app-4'] });
    expect((await appOptions(user)).length).toBe(5);
  });

  it('a picked device with one app of its platform: no app select, nothing of the other platform is sent', async () => {
    const { user } = await mount([computer({ devices: [pixel, iphone] })], [app(), iosApp]);
    await open(user);
    await pick(user, 'app', /4\.2\.0/);
    expect(choice()).toEqual({ computerId: MAC, appIds: ['app-2'] });
    await pick(user, 'device', /Pixel 8/);
    expect(screen.queryByTestId('device-choice-app')).toBeNull();
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'emulator-5554' });
  });

  it('"Studio seçsin" everywhere sends no choice, also after a pick is taken back', async () => {
    const { user } = await mount(
      [computer({ devices: [pixel, iphone] })],
      [app(), iosApp, androidOld],
    );
    await open(user);
    expect(choice()).toBeNull();
    await pick(user, 'device', /Pixel 8/);
    await pick(user, 'app', /4\.2\.1/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'emulator-5554', appIds: ['app-1'] });
    await pick(user, 'device', 'Studio seçsin');
    await pick(user, 'app', 'Studio seçsin');
    expect(choice()).toBeNull();
    expect(screen.getByTestId('device-choice-toggle').textContent).toBe('Cihaz seçimi');
  });

  it('is cleared after a start: collapsed again, nothing picked', async () => {
    const { user } = await mount([computer({ devices: [pixel, iphone] })], []);
    await open(user);
    await pick(user, 'device', /iPhone 16/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'SIM-1' });
    await user.click(screen.getByRole('button', { name: 'started' }));
    expect(choice()).toBeNull();
    expect(screen.queryByTestId('device-choice-panel')).toBeNull();
    await open(user);
    expect(screen.getByTestId('device-choice-device').textContent).toContain('Studio seçsin');
  });

  it('a picked device that is gone at the next read is not sent', async () => {
    const { user, bridge } = await mount([computer({ devices: [pixel, iphone] }), pc()], []);
    await open(user);
    await pick(user, 'computer', 'Deneme MacBook');
    await pick(user, 'device', /iPhone 16/);
    expect(choice()).toEqual({ computerId: MAC, deviceId: 'SIM-1' });
    bridge.mockResolvedValue(view([computer({ devices: [pixel, phone] }), pc()]));
    // Closed and opened: read again.
    await user.click(screen.getByTestId('device-choice-toggle'));
    await user.click(screen.getByTestId('device-choice-toggle'));
    await waitFor(() => expect(choice()).toEqual({ computerId: MAC }));
  });

  it('asks for nothing in an open conversation', async () => {
    const { bridge, list } = serve([computer(), pc()], [app(), iosApp]);
    render(<Harness active={false} />);
    await settle();
    expect(bridge).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(control()).toBeNull();
  });
});
