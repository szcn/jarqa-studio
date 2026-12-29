import type { FastifyInstance } from 'fastify';
import { AndroidDeviceAddressRequest, API_PREFIX } from '@studio/contracts';
import type { AndroidConnectResult, AndroidDevicesStatus } from '@studio/contracts';
import type { AndroidDevices } from '../devices/android.ts';
import { parseOrThrow } from '../errors.ts';

const BASE = API_PREFIX + '/devices/android';

/**
 * K-372: the Android devices beside the server; connecting and dropping one over the network.
 * In a pod these routes need a signed-in person like every other; they are not on the list of an
 * ordinary MCP user (K-360) nor on the MCP server's own (K-371).
 */
export function registerDeviceRoutes(app: FastifyInstance, devices: AndroidDevices): void {
  const status = async (): Promise<AndroidDevicesStatus> =>
    devices.available
      ? { available: true, allowedNets: devices.allowedNets, devices: await devices.list() }
      : { available: false, allowedNets: [], devices: [] };

  app.get(BASE, status);

  app.post(BASE + '/connect', async (request): Promise<AndroidConnectResult> => {
    const body = parseOrThrow(AndroidDeviceAddressRequest, request.body, 'body');
    const result = await devices.connect(body.address);
    request.log.info({ outcome: result.outcome }, 'android device connect');
    return { available: true, allowedNets: devices.allowedNets, ...result };
  });

  app.post(BASE + '/disconnect', async (request): Promise<AndroidDevicesStatus> => {
    const body = parseOrThrow(AndroidDeviceAddressRequest, request.body, 'body');
    const result = await devices.disconnect(body.address);
    return { available: true, allowedNets: devices.allowedNets, devices: result.devices };
  });
}
