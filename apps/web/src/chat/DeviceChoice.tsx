import type {
  ConversationDeviceChoice,
  DeviceBridgeComputer,
  DeviceBridgeDevice,
  TestApp,
} from '@studio/contracts';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { deviceBridgeApi } from '../api/deviceBridge';
import { testAppsApi } from '../api/testApps';
import { Select, type SelectOption } from '../ds';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';

/**
 * K-391, "elle seçim": before the first message of a new conversation the person may say on
 * which of their computers, on which device there and with which uploaded test app a mobile test
 * runs. Whatever is left alone Studio picks. The control exists only where there is something to
 * pick; the server ignores the choice unless the run is a mobile one.
 */

/** What the person picked; null is "Studio seçsin". */
export interface DevicePick {
  computerId: string | null;
  deviceId: string | null;
  appId: string | null;
}
const NOTHING: DevicePick = { computerId: null, deviceId: null, appId: null };

/** What can be picked from: the viewer's connected computers and the installation's test apps. */
export interface DeviceLists {
  computers: DeviceBridgeComputer[];
  apps: TestApp[];
}

export interface DeviceChoiceModel {
  /** There is something to pick; without it the control is not drawn and nothing is sent. */
  real: boolean;
  /** The computer the test would be sent to: the picked one, or the only connected one. */
  computer: DeviceBridgeComputer | null;
  devices: DeviceBridgeDevice[];
  /**
   * The device the test will use, when that is known: the picked one, or the only one of the
   * computer. Null: Studio picks among several.
   */
  device: DeviceBridgeDevice | null;
  /** The apps that can be picked: those of the device's platform; all while no device is known. */
  apps: TestApp[];
  showComputer: boolean;
  showDevice: boolean;
  showApp: boolean;
  /** Several computers are connected and none is picked: the other picks cannot be sent yet. */
  needsComputer: boolean;
}

export function deviceChoiceModel(lists: DeviceLists, pick: DevicePick): DeviceChoiceModel {
  const { computers } = lists;
  const computer =
    computers.find((entry) => entry.computerId === pick.computerId) ??
    (computers.length === 1 ? computers[0]! : null);
  const devices = computer?.devices ?? [];
  const device =
    devices.find((entry) => entry.id === pick.deviceId) ??
    (devices.length === 1 ? devices[0]! : null);
  // An app of the other platform cannot be installed on the device, so it is not offered.
  const apps =
    device === null ? lists.apps : lists.apps.filter((app) => app.platform === device.platform);
  const showComputer = computers.length > 1;
  const showDevice = devices.length > 1;
  // A choice needs a computer to be sent to (`computerId` is required by the contract).
  const showApp = computers.length > 0 && apps.length > 1;
  return {
    real: showComputer || showDevice || showApp,
    computer,
    devices,
    device,
    apps,
    showComputer,
    showDevice,
    showApp,
    needsComputer: showComputer && computer === null,
  };
}

/**
 * A pick whose computer, device or app is no longer listed counts as not picked. So does an app
 * of another platform than the device's: picking another device drops it.
 */
function listedPick(lists: DeviceLists | null, pick: DevicePick): DevicePick {
  if (lists === null) return NOTHING;
  const computerId = lists.computers.some((entry) => entry.computerId === pick.computerId)
    ? pick.computerId
    : null;
  const { apps, computer } = deviceChoiceModel(lists, { ...pick, computerId });
  return {
    computerId,
    // The model found the device among this computer's; one it did not find is not a pick.
    deviceId:
      computer !== null && computer.devices.some((entry) => entry.id === pick.deviceId)
        ? pick.deviceId
        : null,
    appId: computer !== null && apps.some((entry) => entry.id === pick.appId) ? pick.appId : null,
  };
}

/** What goes into `POST /api/conversations`; undefined when Studio picks everything. */
export function toDeviceChoice(
  lists: DeviceLists | null,
  pick: DevicePick,
): ConversationDeviceChoice | undefined {
  if (lists === null) return undefined;
  const clean = listedPick(lists, pick);
  const model = deviceChoiceModel(lists, clean);
  if (!model.real || model.computer === null) return undefined;
  const deviceId = model.showDevice ? clean.deviceId : null;
  const appId = model.showApp ? clean.appId : null;
  if (clean.computerId === null && deviceId === null && appId === null) return undefined;
  return {
    computerId: model.computer.computerId,
    ...(deviceId === null ? {} : { deviceId }),
    // The contract takes up to one app per platform; this control picks one.
    ...(appId === null ? {} : { appIds: [appId] }),
  };
}

export interface DeviceChoiceState {
  /** Null: not read yet, no bridge here, or a read failed. The control is then not drawn. */
  lists: DeviceLists | null;
  pick: DevicePick;
  setPick(pick: DevicePick): void;
  open: boolean;
  setOpen(open: boolean): void;
  /** For the next send; undefined sends no `device`. */
  choice: ConversationDeviceChoice | undefined;
  /** After a successful start: the choice was for that send only. */
  clear(): void;
}

/**
 * Reads the two lists when the new-conversation composer mounts (`active`) and again when the
 * control is opened. Without a bridge the test apps are not asked for. A failed read hides the
 * control and says nothing: the test still starts with Studio's own choice.
 */
export function useDeviceChoice(active: boolean): DeviceChoiceState {
  const [lists, setLists] = useState<DeviceLists | null>(null);
  const [pick, setPick] = useState<DevicePick>(NOTHING);
  const [open, setOpenState] = useState(false);
  /** Only the answer to the last read counts; an unmount or a leave drops every answer. */
  const reads = useRef(0);

  const read = useCallback(() => {
    const mine = (reads.current += 1);
    const current = () => mine === reads.current;
    deviceBridgeApi
      .deviceBridge()
      .then(async (view): Promise<DeviceLists | null> => {
        if (!view.available) return null;
        const apps = await testAppsApi.list();
        return {
          computers: view.computers.filter((computer) => computer.connected),
          apps: apps.items,
        };
      })
      .then(
        (next) => {
          if (current()) setLists(next);
        },
        () => {
          if (current()) setLists(null);
        },
      );
  }, []);

  useEffect(() => {
    if (active) read();
    return () => {
      reads.current += 1;
      setLists(null);
      setPick(NOTHING);
      setOpenState(false);
    };
  }, [active, read]);

  const clean = useMemo(() => listedPick(lists, pick), [lists, pick]);
  const choice = useMemo(() => toDeviceChoice(lists, clean), [lists, clean]);
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      if (next) read();
    },
    [read],
  );
  const clear = useCallback(() => {
    setPick(NOTHING);
    setOpenState(false);
  }, []);

  return { lists, pick: clean, setPick, open, setOpen, choice, clear };
}

/** The select value of "Studio seçsin" (ids are never empty). */
const AUTO = '';

const deviceLabel = (device: DeviceBridgeDevice): string =>
  [
    device.name,
    t(('settings.deviceBridge.platform.' + device.platform) as MessageKey),
    t(('settings.deviceBridge.kind.' + device.kind) as MessageKey),
    device.osVersion,
  ]
    .filter((part) => part !== undefined && part !== '')
    .join(' · ');

const appLabel = (app: TestApp): string =>
  [
    app.name.trim() === '' ? app.fileName : app.name,
    t(('settings.testApps.platform.' + app.platform) as MessageKey),
    [app.version, app.build === '' ? '' : `(${app.build})`].filter((part) => part !== '').join(' '),
  ]
    .filter((part) => part !== '')
    .join(' · ');

function Field({
  label,
  testId,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  testId: string;
  value: string | null;
  options: readonly SelectOption<string>[];
  disabled?: boolean;
  onChange(value: string | null): void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span id={labelId} className="text-xs font-medium text-fg-secondary">
        {label}
      </span>
      <Select
        aria-labelledby={labelId}
        value={value ?? AUTO}
        onValueChange={(next) => onChange(next === AUTO ? null : next)}
        options={[{ value: AUTO, label: t('chat.deviceChoice.auto') }, ...options]}
        disabled={disabled}
        className="max-w-full"
        data-testid={testId}
      />
    </div>
  );
}

/** "Cihaz seçimi": collapsed until asked for; not drawn where there is nothing to pick. */
export function DeviceChoiceControl({
  state,
  className = 'mb-2',
}: {
  state: DeviceChoiceState;
  /** Where it stands: above the composer by default; K-452 puts it in the composer's card. */
  className?: string;
}) {
  const { lists, pick, setPick, open, setOpen, choice } = state;
  const panelId = useId();
  const helperId = useId();
  if (lists === null) return null;
  const model = deviceChoiceModel(lists, pick);
  if (!model.real) return null;
  return (
    <div
      className={cx('flex min-w-0 flex-col gap-1.5', open && 'basis-full', className)}
      data-testid="device-choice"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
        data-testid="device-choice-toggle"
        data-picked={choice === undefined ? 'false' : 'true'}
        className="inline-flex h-7 items-center gap-1 self-start rounded-sm pr-2 pl-1 text-xs text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg pointer-coarse:h-10"
      >
        <ChevronRight
          className={cx('size-3.5 transition-transform motion-fast', open && 'rotate-90')}
          aria-hidden="true"
        />
        {t('chat.deviceChoice.label')}
        {choice === undefined ? null : (
          <span className="text-fg-muted"> · {t('chat.deviceChoice.manual')}</span>
        )}
      </button>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label={t('chat.deviceChoice.label')}
          aria-describedby={model.needsComputer ? helperId : undefined}
          data-testid="device-choice-panel"
          className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-md border border-line bg-panel px-3 py-2"
        >
          {model.showComputer ? (
            <Field
              label={t('chat.deviceChoice.computer')}
              testId="device-choice-computer"
              value={pick.computerId}
              options={lists.computers.map((computer) => ({
                value: computer.computerId,
                label: computer.computer,
              }))}
              // Another computer has other devices: the device pick does not carry over.
              onChange={(computerId) => setPick({ ...pick, computerId, deviceId: null })}
            />
          ) : null}
          {model.showDevice ? (
            <Field
              label={t('chat.deviceChoice.device')}
              testId="device-choice-device"
              value={pick.deviceId}
              options={model.devices.map((device) => ({
                value: device.id,
                label: deviceLabel(device),
              }))}
              onChange={(deviceId) => setPick({ ...pick, deviceId })}
            />
          ) : null}
          {model.showApp ? (
            <Field
              label={t('chat.deviceChoice.app')}
              testId="device-choice-app"
              value={pick.appId}
              options={model.apps.map((app) => ({ value: app.id, label: appLabel(app) }))}
              disabled={model.needsComputer}
              onChange={(appId) => setPick({ ...pick, appId })}
            />
          ) : null}
          {model.needsComputer ? (
            <p
              id={helperId}
              data-testid="device-choice-helper"
              className="basis-full text-xs text-pretty text-fg-secondary"
            >
              {t('chat.deviceChoice.computerFirst')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
