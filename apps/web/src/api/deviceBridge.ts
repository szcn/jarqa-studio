import { DeviceBridgeView } from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';

/**
 * K-379: the viewer's own device bridge. On a shared installation a mobile test runs on a device
 * at the person's own computer; a small bridge there connects out to Studio. This reads what
 * Studio knows of it (the sentence to show, the computers, their devices) and lets the person
 * cut a computer's connection.
 */
export type DeviceBridgeApi = ReturnType<typeof createDeviceBridgeApi>;

const BASE = '/api/device-bridge';

export function createDeviceBridgeApi(options: ApiClientOptions = {}) {
  const { request, requestEmpty } = createApiClient(options);
  return {
    /** Where the bridge is not offered the answer says so (`available: false`). */
    deviceBridge: () => request(DeviceBridgeView, BASE),
    /** Cuts the connection of one of the viewer's own computers. 204; 404 when it is not connected. */
    disconnectComputer: (computerId: string) =>
      requestEmpty(`${BASE}/computers/${encodeURIComponent(computerId)}`, { method: 'DELETE' }),
  };
}

export const deviceBridgeApi = createDeviceBridgeApi();
