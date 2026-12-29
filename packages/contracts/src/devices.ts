import { z } from 'zod';

/**
 * K-372: sunucunun yanındaki Android cihazlar ve ağ üzerinden bağlama. Ortak kurulumda kimsenin
 * sunucu yanında kabuğu yoktur; "adb connect" dar bir işlem olarak sunulur.
 */
export const AndroidDeviceState = z.enum(['device', 'unauthorized', 'offline', 'other']);
export type AndroidDeviceState = z.infer<typeof AndroidDeviceState>;

export const AndroidDevice = z.object({
  /** adb kimliği: seri numarası, emulator-5554 ya da IP:port. */
  id: z.string().max(100),
  state: AndroidDeviceState,
  model: z.string().max(100).nullable(),
  /** Ağ üzerinden bağlı (IP:port); yalnız bunlar buradan ayrılabilir. */
  network: z.boolean(),
});
export type AndroidDevice = z.infer<typeof AndroidDevice>;

/** GET /api/devices/android. "available": adb var ve izinli ağ aralığı ayarlı. */
export const AndroidDevicesStatus = z.object({
  available: z.boolean(),
  /** Bağlanılabilecek ağ aralıkları (CIDR); kişi adresin neden reddedildiğini görsün. */
  allowedNets: z.array(z.string().max(40)).max(50),
  devices: z.array(AndroidDevice).max(200),
});
export type AndroidDevicesStatus = z.infer<typeof AndroidDevicesStatus>;

/** POST /api/devices/android/connect ve /disconnect. Adres: IPv4:port. */
export const AndroidDeviceAddressRequest = z.object({ address: z.string().max(100) });
export type AndroidDeviceAddressRequest = z.infer<typeof AndroidDeviceAddressRequest>;

/** Adresin reddedilme nedeni: 400 validation_failed, details[0] = { path: 'body.address', message }. */
export const AndroidAddressRefusal = z.enum(['format', 'not_allowed']);
export type AndroidAddressRefusal = z.infer<typeof AndroidAddressRefusal>;

/**
 * Bağlama sonucu. "unauthorized": telefon izin sorusunu gösteriyor (kişi telefonda onaylar, sonra
 * yeniden dener ya da listeyi yeniler). "failed": adb'nin söylediği "detail" içinde.
 */
export const AndroidConnectResult = AndroidDevicesStatus.extend({
  outcome: z.enum(['connected', 'unauthorized', 'failed']),
  detail: z.string().max(300).nullable(),
});
export type AndroidConnectResult = z.infer<typeof AndroidConnectResult>;
