import { deviceBridgeText, type DeviceBridgeView } from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createDeviceBridgeApi } from './deviceBridge';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function apiWith(handler: (url: string, init?: RequestInit) => Response) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  return { api: createDeviceBridgeApi({ fetch: fetch as typeof globalThis.fetch }), fetch };
}

const view: DeviceBridgeView = {
  available: true,
  code: 'not_connected',
  message: deviceBridgeText('not_connected'),
  computers: [],
  installMac: 'https://studio.example.test/api/device-bridge/install/mac',
  installWindows: 'https://studio.example.test/api/device-bridge/install/windows',
};

describe('device bridge api (K-379)', () => {
  it('reads the view with the contract schema', async () => {
    const { api, fetch } = apiWith(() => json(view));
    await expect(api.deviceBridge()).resolves.toEqual(view);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('/api/device-bridge');
    // K-391: the platform and kind a waiting test asked for.
    await api.deviceBridge({ platform: 'android', kind: 'virtual' });
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      '/api/device-bridge?platform=android&kind=virtual',
    );
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/device-bridge');
    expect(fetch.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
  });

  it('rejects an answer that does not match the contract', async () => {
    const { api } = apiWith(() => json({ available: true, code: 'elsewhere' }));
    await expect(api.deviceBridge()).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('cuts a computer with a DELETE on its own path; a 404 is a refusal', async () => {
    const { api, fetch } = apiWith(() => new Response(null, { status: 204 }));
    await expect(api.disconnectComputer('ab12cd34/x')).resolves.toBeUndefined();
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/device-bridge/computers/ab12cd34%2Fx');
    expect(fetch.mock.calls[0]?.[1]?.method).toBe('DELETE');

    const gone = apiWith(() =>
      json({ error: { code: 'not_found', message: 'bağlı değil', requestId: 'r1' } }, 404),
    );
    await expect(gone.api.disconnectComputer('ab12cd34')).rejects.toMatchObject({ status: 404 });
  });
});
