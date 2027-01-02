import {
  DEVICE_BRIDGE_IPHONE_NOTE,
  DEVICE_BRIDGE_PARALLEL_NOTE,
  DEVICE_BRIDGE_SCREEN_NOTE,
  type DeviceBridgeComputer,
  type DeviceBridgeView,
} from '@studio/contracts';
import { useCallback, useEffect, useState } from 'react';
import { ApiClientError } from '../api/client';
import { deviceBridgeApi } from '../api/deviceBridge';
import { Badge, Button, Panel, toast } from '../ds';
import { t, type MessageKey } from '../i18n';

/** How often the section reads the bridge again while the tab is on screen. */
export const DEVICE_BRIDGE_REFRESH_MS = 10_000;

/** The server's own words when it gave some, else nothing (the title already says what failed). */
const reasonOf = (error: unknown): string | undefined =>
  error instanceof ApiClientError && !error.isUnreachable ? error.message : undefined;

/**
 * K-379: "Bilgisayarımdaki cihaz". On a shared installation a mobile test runs on a device at
 * the person's own computer, through the bridge that computer keeps open to Studio. This shows
 * what Studio knows of it: the server's sentence as it is, each computer with its devices, and
 * a way to cut a connected computer. Rendered only where the server says the bridge is offered.
 * Read again every ten seconds while the tab is visible, and at once when it becomes visible.
 */
export function DeviceBridgeSettings() {
  const [view, setView] = useState<DeviceBridgeView | null>(null);
  const [cutting, setCutting] = useState<string | null>(null);

  const load = useCallback(
    () =>
      deviceBridgeApi.deviceBridge().then(
        (next) => next,
        () => null,
      ),
    [],
  );

  useEffect(() => {
    let alive = true;
    const read = async () => {
      const next = await load();
      // A failed read keeps what is on screen; the next one corrects it.
      if (alive && next !== null) setView(next);
    };
    const whenVisible = () => {
      if (document.visibilityState === 'visible') void read();
    };
    void read();
    const timer = setInterval(whenVisible, DEVICE_BRIDGE_REFRESH_MS);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [load]);

  if (view === null || !view.available) return null;

  const cut = async (computer: DeviceBridgeComputer) => {
    setCutting(computer.computerId);
    try {
      await deviceBridgeApi.disconnectComputer(computer.computerId);
      toast({ tone: 'success', title: t('settings.deviceBridge.disconnected') });
    } catch (failure) {
      toast({
        tone: 'failure',
        title: t('settings.deviceBridge.disconnectFailed'),
        description: reasonOf(failure),
      });
    } finally {
      const next = await load();
      if (next !== null) setView(next);
      setCutting(null);
    }
  };

  return (
    <Panel flush title={t('settings.deviceBridge.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="device-bridge-settings">
        <p className="text-sm text-pretty text-fg-body" data-testid="device-bridge-message">
          {view.message}
        </p>

        {view.computers.length === 0 ? (
          <p className="text-sm text-pretty text-fg-muted" data-testid="device-bridge-empty">
            {t('settings.deviceBridge.empty')}
          </p>
        ) : (
          <ul
            className="flex flex-col gap-3"
            aria-label={t('settings.deviceBridge.computersLabel')}
          >
            {view.computers.map((computer) => (
              <li
                key={computer.computerId}
                className="flex flex-col gap-1.5"
                data-testid={'device-bridge-computer-' + computer.computerId}
              >
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium break-words text-fg">{computer.computer}</span>
                  <span className="text-xs text-fg-muted">
                    {t(('settings.deviceBridge.os.' + computer.os) as MessageKey)}
                  </span>
                  <Badge tone={computer.connected ? 'success' : 'neutral'}>
                    {t(
                      computer.connected
                        ? 'settings.deviceBridge.connected'
                        : 'settings.deviceBridge.notConnected',
                    )}
                  </Badge>
                  {computer.busyPlatforms !== undefined && computer.busyPlatforms.length > 0 ? (
                    // K-466: an iPhone and an Android test may run here at the same time.
                    computer.busyPlatforms.map((platform) => (
                      <Badge key={platform} tone="running">
                        {t(('settings.deviceBridge.busyOn.' + platform) as MessageKey)}
                      </Badge>
                    ))
                  ) : computer.busy ? (
                    <Badge tone="running">{t('settings.deviceBridge.busy')}</Badge>
                  ) : null}
                  {computer.connected ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      loading={cutting === computer.computerId}
                      disabled={cutting !== null}
                      aria-label={t('settings.deviceBridge.disconnectNamed', {
                        computer: computer.computer,
                      })}
                      onClick={() => void cut(computer)}
                      data-testid={'device-bridge-cut-' + computer.computerId}
                    >
                      {t('settings.deviceBridge.disconnect')}
                    </Button>
                  ) : null}
                </div>
                {computer.devices.length === 0 ? (
                  <p className="text-xs text-fg-muted">{t('settings.deviceBridge.noDevices')}</p>
                ) : (
                  <ul
                    className="flex flex-col gap-1"
                    aria-label={t('settings.deviceBridge.devicesLabel', {
                      computer: computer.computer,
                    })}
                  >
                    {computer.devices.map((device) => (
                      <li
                        key={device.platform + ':' + device.id}
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm"
                        data-testid={'device-bridge-device-' + device.id}
                      >
                        <span className="break-words text-fg-body">{device.name}</span>
                        <span className="text-xs text-fg-muted">
                          {[
                            t(('settings.deviceBridge.platform.' + device.platform) as MessageKey),
                            t(('settings.deviceBridge.kind.' + device.kind) as MessageKey),
                            device.osVersion,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {computer.iphonePlugged ? (
                  <p
                    className="text-xs text-pretty text-fg-secondary"
                    data-testid={'device-bridge-iphone-' + computer.computerId}
                  >
                    {DEVICE_BRIDGE_IPHONE_NOTE}
                  </p>
                ) : null}
                {computer.parallelAfterUpdate === true ? (
                  <p
                    className="text-xs text-pretty text-fg-secondary"
                    data-testid={'device-bridge-parallel-' + computer.computerId}
                  >
                    {DEVICE_BRIDGE_PARALLEL_NOTE}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <p className="text-xs text-pretty text-fg-muted" data-testid="device-bridge-screen-note">
          {DEVICE_BRIDGE_SCREEN_NOTE}
        </p>
      </div>
    </Panel>
  );
}
