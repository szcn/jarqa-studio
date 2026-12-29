import {
  AndroidConnectResult,
  AndroidDevicesStatus,
  type AndroidDeviceAddressRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';

/**
 * K-372: the Android devices beside the server, and connecting one over the network. A refused
 * address answers 400 validation_failed with
 * details[0] = { path: 'body.address', message: 'format' | 'not_allowed' }.
 */
export type DevicesApi = ReturnType<typeof createDevicesApi>;

const BASE = '/api/devices/android';

export function createDevicesApi(options: ApiClientOptions = {}) {
  const request = createApiClient(options).request;
  const post = (body: AndroidDeviceAddressRequest) => ({
    method: 'POST',
    body: JSON.stringify(body),
  });
  return {
    android: () => request(AndroidDevicesStatus, BASE),
    connectAndroid: (body: AndroidDeviceAddressRequest) =>
      request(AndroidConnectResult, BASE + '/connect', post(body)),
    disconnectAndroid: (body: AndroidDeviceAddressRequest) =>
      request(AndroidDevicesStatus, BASE + '/disconnect', post(body)),
  };
}

export const devicesApi = createDevicesApi();
