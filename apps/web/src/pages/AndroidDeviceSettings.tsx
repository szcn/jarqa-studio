import {
  AndroidAddressRefusal,
  type AndroidDevice,
  type AndroidDeviceState,
  type AndroidDevicesStatus,
} from '@studio/contracts';
import { useEffect, useState } from 'react';
import { ApiClientError } from '../api/client';
import { devicesApi } from '../api/devices';
import { Badge, Button, Input, Panel, toast, type Tone } from '../ds';
import { t, type MessageKey } from '../i18n';

const STATE_TONE: Record<AndroidDeviceState, Tone> = {
  device: 'success',
  unauthorized: 'warning',
  offline: 'failure',
  other: 'neutral',
};

/** A refused address in our words, else the server's, else "could not reach the server". */
function failureText(error: unknown): string {
  if (error instanceof ApiClientError) {
    const refusal = AndroidAddressRefusal.safeParse(error.details?.[0]?.message);
    if (refusal.success) return t(('settings.android.err.' + refusal.data) as MessageKey);
    if (!error.isUnreachable) return error.message;
  }
  return t('settings.android.err.unreachable');
}

/**
 * K-372: "Android cihaz". Lists the Android devices beside the server and connects one by its
 * network address (IPv4:port). On a shared installation nobody has a shell beside the server, so
 * this is where a test phone is attached. Rendered only where the server says it can be done
 * (adb present and an allowed network configured).
 */
export function AndroidDeviceSettings() {
  const [status, setStatus] = useState<AndroidDevicesStatus | null>(null);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    devicesApi.android().then(
      (next) => {
        if (alive) setStatus(next);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  if (status === null || !status.available) return null;

  const refresh = async () => {
    setBusy(true);
    try {
      setStatus(await devicesApi.android());
      setNote(undefined);
    } catch (failure) {
      setNote(failureText(failure));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const { outcome, detail, ...next } = await devicesApi.connectAndroid({
        address: address.trim(),
      });
      setStatus(next);
      if (outcome === 'connected') {
        setAddress('');
        toast({ tone: 'success', title: t('settings.android.connected') });
      } else if (outcome === 'unauthorized') {
        setNote(t('settings.android.unauthorized'));
      } else {
        const head = t('settings.android.failed') + (detail ? ': ' + detail : '');
        setNote(head + '. ' + t('settings.android.failedHint'));
      }
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy(false);
    }
  };

  const drop = async (device: AndroidDevice) => {
    setBusy(true);
    setNote(undefined);
    try {
      setStatus(await devicesApi.disconnectAndroid({ address: device.id }));
      toast({ tone: 'success', title: t('settings.android.dropped') });
    } catch (failure) {
      setNote(failureText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel flush title={t('settings.android.title')}>
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="android-device-settings">
        <p className="text-sm text-pretty text-fg-secondary">{t('settings.android.body')}</p>
        <p className="text-xs break-words text-fg-muted" data-testid="android-nets">
          {t('settings.android.nets', { nets: status.allowedNets.join(', ') })}
        </p>

        {status.devices.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="android-empty">
            {t('settings.android.empty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {status.devices.map((device) => (
              <li
                key={device.id}
                className="flex flex-wrap items-center gap-2 text-sm"
                data-testid={'android-device-' + device.id}
              >
                <code className="break-all text-fg-body">{device.id}</code>
                {device.model ? <span className="text-fg-secondary">{device.model}</span> : null}
                <Badge tone={STATE_TONE[device.state]}>
                  {t(('settings.android.state.' + device.state) as MessageKey)}
                </Badge>
                {device.network ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() => void drop(device)}
                    data-testid={'android-drop-' + device.id}
                  >
                    {t('settings.android.drop')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (address.trim() !== '' && !busy) void connect();
          }}
        >
          <Input
            label={t('settings.android.addressLabel')}
            hint={error ? undefined : t('settings.android.addressHint')}
            error={error}
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              if (error) setError(undefined);
            }}
            placeholder={t('settings.android.placeholder')}
            autoComplete="off"
            spellCheck={false}
            inputMode="decimal"
            data-testid="android-address"
          />
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={address.trim() === ''}
              data-testid="android-connect"
            >
              {t('settings.android.connect')}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => void refresh()}
              data-testid="android-refresh"
            >
              {t('settings.android.refresh')}
            </Button>
          </div>
        </form>
        {note ? (
          <p className="text-xs text-pretty text-fg-body" role="status" data-testid="android-note">
            {note}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
