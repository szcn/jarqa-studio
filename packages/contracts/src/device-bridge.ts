import { z } from 'zod';

/**
 * K-379: cihaz köprüsü. Ortak kurulumdaki Studio, mobil testi kişinin KENDİ bilgisayarındaki
 * cihazda koşturur: bilgisayardaki küçük köprü Studio'ya dışarı doğru bağlanır
 * (`/api/device-bridge`, uzun yoklama + POST), mobil aracın komutları ona iletilir.
 *
 * Bu dosya iki tarafın konuştuğu biçimi ve kişiye gösterilen metinleri tutar. Metinler tek
 * tablodadır: web ve MCP sunucusu aynı cümleyi gösterir.
 */
export const DEVICE_BRIDGE_PROTOCOL = 1;
/** Kişi başına aynı anda bağlı bilgisayar. */
export const DEVICE_BRIDGE_COMPUTERS_MAX = 5;
/** Bir yoklamanın en uzun bekletilmesi (sn). */
export const DEVICE_BRIDGE_POLL_SECONDS = 25;
/** Son ilişki bundan yeniyse (ya da açık yoklama varsa) bilgisayar bağlı sayılır. */
export const DEVICE_BRIDGE_ALIVE_MS = 40_000;

/** Bir platformun o bilgisayardaki durumu. */
export const DeviceBridgePlatformState = z.enum([
  'ready',
  'startable',
  'unauthorized',
  'no_device',
  'no_tools',
  'no_simulator',
  'no_xcode',
  'needs_mac',
  'start_failed',
  // Düzeltme 4, madde 8: istenen türde (sanal / gerçek) ya da seçilen kimlikte cihaz yok.
  'no_emulator',
  'no_phone',
  'device_gone',
]);
export type DeviceBridgePlatformState = z.infer<typeof DeviceBridgePlatformState>;

export const DeviceBridgePlatform = z.enum(['android', 'ios']);
export type DeviceBridgePlatform = z.infer<typeof DeviceBridgePlatform>;

const Label = z.string().max(120);

export const DeviceBridgeDevice = z.object({
  id: Label.min(1),
  platform: DeviceBridgePlatform,
  kind: z.enum(['phone', 'emulator', 'simulator']),
  name: Label,
  osVersion: z.string().max(40).optional(),
  online: z.boolean().optional(),
});
export type DeviceBridgeDevice = z.infer<typeof DeviceBridgeDevice>;

/** `POST /api/device-bridge/sessions`. */
export const DeviceBridgeSessionRequest = z.object({
  protocol: z.number().int(),
  bridge: z.string().max(40),
  computerId: z.string().regex(/^[a-f0-9-]{8,64}$/),
  computer: Label,
  os: z.enum(['macos', 'windows', 'linux']),
  osVersion: z.string().max(40).optional(),
  mobilecli: z.string().max(40).optional(),
});
export type DeviceBridgeSessionRequest = z.infer<typeof DeviceBridgeSessionRequest>;

export const DeviceBridgeSessionResponse = z.object({
  session: z.string(),
  user: z.string(),
  pollSeconds: z.number().int().positive(),
});
export type DeviceBridgeSessionResponse = z.infer<typeof DeviceBridgeSessionResponse>;

/** `PUT /api/device-bridge/state`: bilgisayarın bildirdiği cihaz durumu. */
export const DeviceBridgeState = z.object({
  android: DeviceBridgePlatformState,
  ios: DeviceBridgePlatformState,
  starting: Label.nullable().optional(),
  iphonePlugged: z.boolean().optional(),
  devices: z.array(DeviceBridgeDevice).max(20).default([]),
});
export type DeviceBridgeState = z.infer<typeof DeviceBridgeState>;

/** `prepare` işinin sonucu (köprüden). */
export const DeviceBridgePrepareResult = z.object({
  status: DeviceBridgePlatformState,
  device: DeviceBridgeDevice.nullable(),
  android: DeviceBridgePlatformState.optional(),
  ios: DeviceBridgePlatformState.optional(),
  iphonePlugged: z.boolean().optional(),
  /** Açılamayan cihazın adı (`start_failed` cümlesi için) ya da null. */
  failed: z.string().max(200).nullable().optional(),
});
export type DeviceBridgePrepareResult = z.infer<typeof DeviceBridgePrepareResult>;

/** Kişiye gösterilen durum: köprünün kodları + Studio'nun bildikleri. */
export const DeviceBridgeNoticeCode = z.enum([
  'ready',
  'not_connected',
  'disconnected',
  'no_android',
  'unauthorized',
  'needs_mac',
  'no_ios',
  'start_failed',
  'device_busy',
  'bridge_outdated',
  'guards_on',
  'no_emulator',
  'no_phone',
  'device_gone',
]);
export type DeviceBridgeNoticeCode = z.infer<typeof DeviceBridgeNoticeCode>;

/**
 * Tek tablo: web ve MCP aynı cümleyi gösterir. `{ad}` açılamayan cihazın, `{bilgisayar}` daha
 * önce bağlanmış bilgisayarın adıdır.
 */
export const DEVICE_BRIDGE_TEXT: Record<DeviceBridgeNoticeCode, string> = {
  ready: 'Bilgisayarın bağlı ve test için bir cihaz hazır.',
  not_connected:
    'Bilgisayarın Studio\'ya bağlı değil. "MCP anahtarım" ekranındaki komutu Terminal\'e yapıştır, sonra testi yeniden iste.',
  disconnected:
    '{bilgisayar} şu an Studio\'ya bağlı değil. Bilgisayarın açık, VPN\'in bağlı olsun. Yine olmazsa "MCP anahtarım" ekranındaki komutu yeniden yapıştır.',
  no_android:
    "Bu bilgisayarda Android telefon ya da emülatör yok. USB hata ayıklaması açık bir telefon tak ya da Android Studio'yu kurup bir sanal cihaz oluştur.",
  unauthorized:
    'Telefonun takılı ama izin vermemiş. Telefon ekranında "USB hata ayıklamasına izin ver" sorusunu onayla.',
  needs_mac: "iPhone testi Mac ister. İstersen aynı testi Android'de koşabilirim.",
  no_ios:
    "iPhone simülatörü için App Store'dan Xcode'u kur ve bir kez aç. Büyük indirme: toplam yaklaşık 12 GB.",
  start_failed: '{ad} açılamadı. Cihazı elle açıp testi yeniden iste.',
  device_busy: 'Bu cihazda başka bir test sürüyor. O bitince yeniden iste.',
  bridge_outdated: 'Köprünün yeni sürümü var. "MCP anahtarım" ekranındaki komutu yeniden yapıştır.',
  guards_on: "Bu Studio'da mobil test kapalı, çünkü ajan korumaları açık. Studio yöneticisine sor.",
  no_emulator:
    "Bu bilgisayarda Android emülatörü yok. Android Studio'dan bir sanal cihaz oluştur ya da testi takılı telefonunda iste.",
  no_phone:
    'Takılı ve izinli Android telefon yok. Telefonunu USB hata ayıklaması açık tak ya da testi emülatörde iste.',
  device_gone: 'Seçtiğin cihaz şu an bağlı değil. Cihazı açıp ya da takıp testi yeniden iste.',
};
/** Engel değil, bilgi: takılı iPhone atlandı. */
export const DEVICE_BRIDGE_IPHONE_NOTE =
  'Takılı iPhone test için hazırlanmamış. Test iPhone simülatöründe sürüyor.';
/** Ayarlar'daki bölümde gösterilen tek cümle. */
export const DEVICE_BRIDGE_SCREEN_NOTE = 'Test sürerken bağlı telefonun ekranı rapora girer.';

/** Bir platform durumunun kişiye gösterilen karşılığı. */
export function deviceBridgeNoticeOf(state: DeviceBridgePlatformState): DeviceBridgeNoticeCode {
  switch (state) {
    case 'ready':
    case 'startable':
      return 'ready';
    case 'unauthorized':
      return 'unauthorized';
    case 'no_device':
    case 'no_tools':
      return 'no_android';
    case 'no_simulator':
    case 'no_xcode':
      return 'no_ios';
    case 'needs_mac':
      return 'needs_mac';
    case 'start_failed':
      return 'start_failed';
    case 'no_emulator':
      return 'no_emulator';
    case 'no_phone':
      return 'no_phone';
    case 'device_gone':
      return 'device_gone';
  }
}

export function deviceBridgeText(
  code: DeviceBridgeNoticeCode,
  names: { device?: string | null; computer?: string | null } = {},
): string {
  return DEVICE_BRIDGE_TEXT[code]
    .replace('{ad}', names.device?.trim() || 'Cihaz')
    .replace('{bilgisayar}', names.computer?.trim() || 'Bilgisayarın');
}

export const DeviceBridgeComputer = z.object({
  computerId: z.string(),
  computer: z.string(),
  os: DeviceBridgeSessionRequest.shape.os,
  connected: z.boolean(),
  /** Bu bilgisayarda süren koşu var mı. */
  busy: z.boolean(),
  android: DeviceBridgePlatformState.nullable(),
  ios: DeviceBridgePlatformState.nullable(),
  starting: z.string().nullable(),
  iphonePlugged: z.boolean(),
  devices: z.array(DeviceBridgeDevice),
  connectedAt: z.string(),
});
export type DeviceBridgeComputer = z.infer<typeof DeviceBridgeComputer>;

/** `GET /api/device-bridge`: kişinin kendi köprüsü (Ayarlar, test ekranı, MCP). */
export const DeviceBridgeView = z.object({
  /** Bu kurulumda köprü var mı (ortak kurulum + kişisel MCP anahtarı). */
  available: z.boolean(),
  code: DeviceBridgeNoticeCode,
  message: z.string(),
  computers: z.array(DeviceBridgeComputer),
  /**
   * Kurulum betiğinin tam adresi (`…/api/device-bridge/install/mac`); kurulumun dış adresi
   * ayarlı değilse null. Ekrandaki tek satırlık komut bundan kurulur; içinde anahtar olmaz.
   */
  installMac: z.string().nullable(),
});
export type DeviceBridgeView = z.infer<typeof DeviceBridgeView>;
