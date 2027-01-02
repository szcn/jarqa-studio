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
/** 2. teslim: koşu sürerken kopan köprünün dönmesi, son ilişkiden başlayarak bu kadar beklenir. */
export const DEVICE_BRIDGE_RETURN_MS = 90_000;
/** 2. teslim: Studio `app` işinin (indir, denetle, kur) bitmesini bu kadar bekler. */
export const DEVICE_BRIDGE_APP_WAIT_MS = 900_000;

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

const ComputerId = z.string().regex(/^[a-f0-9-]{8,64}$/);

/** `POST /api/device-bridge/sessions`. */
export const DeviceBridgeSessionRequest = z.object({
  protocol: z.number().int(),
  bridge: z.string().max(40),
  computerId: ComputerId,
  computer: Label,
  os: z.enum(['macos', 'windows', 'linux']),
  osVersion: z.string().max(40).optional(),
  mobilecli: z.string().max(40).optional(),
  /**
   * K-466: bu oturum bilgisayarın tamamı değil, tek platformu süren parçasıdır. iPhone ve Android
   * testinin aynı anda koşabilmesi için köprü iki oturum açar; her parçanın kendi `computerId`'si,
   * kendi şeritleri ve kendi durumu vardır. `of`: bilgisayarın kendi kimliği (kişiye gösterilen ve
   * elle seçilen odur); iki parçada aynıdır. Alan yoksa oturum bütün bilgisayardır ve aynı anda tek
   * test koşar (`mac/3` ve öncesi, Windows, belleği iki cihaza yetmeyen Mac).
   */
  part: z.object({ of: ComputerId, platform: DeviceBridgePlatform }).optional(),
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
  // 2. teslim: koşu sürerken köprü 90 sn içinde dönmedi (ya da döndü, cihaz yok).
  'connection_lost',
  // 2. teslim: test uygulaması koşunun cihazına kurulamadı (cümle nedene göre değişir).
  'app_failed',
]);
export type DeviceBridgeNoticeCode = z.infer<typeof DeviceBridgeNoticeCode>;

/**
 * Tek tablo: web ve MCP aynı cümleyi gösterir. `{ad}` açılamayan cihazın, `{bilgisayar}` daha
 * önce bağlanmış bilgisayarın adıdır. K-394: `{bilgisayarda}` cihazın arandığı yerdir: kişinin
 * bilgisayarının adıyla ("Ayşe-MacBook üzerinde"), ad bilinmiyorsa "Bilgisayarında", birden çok
 * bağlı bilgisayarın hiçbirinde cihaz yoksa "Bağlı bilgisayarlarında". "Bu bilgisayarda" denmez:
 * model onu Studio'nun çalıştığı makine sanmıştı.
 */
export const DEVICE_BRIDGE_TEXT: Record<DeviceBridgeNoticeCode, string> = {
  ready: 'Bilgisayarın bağlı ve test için bir cihaz hazır.',
  not_connected:
    'Bilgisayarın Studio\'ya bağlı değil. "MCP anahtarım" ekranındaki komutu Terminal\'e yapıştır, sonra testi yeniden iste.',
  disconnected:
    '{bilgisayar} şu an Studio\'ya bağlı değil. Bilgisayarın açık, VPN\'in bağlı olsun. Yine olmazsa "MCP anahtarım" ekranındaki komutu yeniden yapıştır.',
  no_android:
    "{bilgisayarda} Android telefon ya da emülatör yok. USB hata ayıklaması açık bir telefon tak ya da Android Studio'yu kurup bir sanal cihaz oluştur.",
  unauthorized:
    'Telefonun takılı ama izin vermemiş. Telefon ekranında "USB hata ayıklamasına izin ver" sorusunu onayla.',
  needs_mac: "iPhone testi Mac ister. İstersen aynı testi Android'de koşabilirim.",
  no_ios:
    "{bilgisayarda} iPhone simülatörü yok. App Store'dan Xcode'u kur ve bir kez aç. Büyük indirme: toplam yaklaşık 12 GB.",
  start_failed: '{ad} açılamadı. Cihazı elle açıp testi yeniden iste.',
  device_busy: 'Bu cihazda başka bir test sürüyor. O bitince yeniden iste.',
  bridge_outdated: 'Köprünün yeni sürümü var. "MCP anahtarım" ekranındaki komutu yeniden yapıştır.',
  guards_on: "Bu Studio'da mobil test kapalı, çünkü ajan korumaları açık. Studio yöneticisine sor.",
  no_emulator:
    "{bilgisayarda} Android emülatörü yok. Android Studio'dan bir sanal cihaz oluştur ya da testi takılı telefonunda iste.",
  no_phone:
    'Takılı ve izinli Android telefon yok. Telefonunu USB hata ayıklaması açık tak ya da testi emülatörde iste.',
  device_gone: 'Seçtiğin cihaz şu an bağlı değil. Cihazı açıp ya da takıp testi yeniden iste.',
  connection_lost:
    "{bilgisayar} ile bağlantı koptu. Bilgisayarın açık ve VPN'in bağlıyken testi yeniden iste.",
  app_failed: 'Test uygulaması cihaza kurulamadı.',
};
/**
 * 2. teslim: kısa kopmada o an köprüde olan komutun sonucu bilinmez; araç bu cümleyi alır. Komut
 * kendiliğinden yinelenmez (dokunma iki kez gitmesin).
 */
export const DEVICE_BRIDGE_BLIP_TEXT = 'Bağlantı bir an koptu. Ekranı yeniden oku, sonra sürdür.';
/** Engel değil, bilgi: takılı iPhone atlandı. */
export const DEVICE_BRIDGE_IPHONE_NOTE =
  'Takılı iPhone test için hazırlanmamış. Test iPhone simülatöründe sürüyor.';
/**
 * K-431: gerçek iPhone istendi (ya da "telefonumda" denip yalnız iPhone takılıydı); gerçek iPhone
 * henüz sürülemediği için test simülatörde koşar. Engel değil, bilgi: kişi yanıtın başında okur.
 */
export const DEVICE_BRIDGE_REAL_IPHONE_NOTE =
  "Gerçek iPhone'da test henüz yapılamıyor; bunun yerine iPhone simülatörü kullanıldı.";
/** K-431: aynı bilginin modele giden hali (sistem istemi ve device.use yanıtı). */
export const DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE =
  'İstek gerçek cihazdı; gerçek iPhone henüz sürülemiyor, bu yüzden Studio testi iPhone simülatörüne verdi. Testi simülatörde sürdür: gerçek iPhone yok diye Android cihaza geçme, kişiden cihaz isteme, bu yüzden engelli (blocked) yazma. Son yanıtının İLK cümlesi aynen şu olsun: "' +
  DEVICE_BRIDGE_REAL_IPHONE_NOTE +
  '"';
/** Ayarlar'daki bölümde gösterilen tek cümle. */
export const DEVICE_BRIDGE_SCREEN_NOTE = 'Test sürerken bağlı telefonun ekranı rapora girer.';
/** K-466: eski Mac köprüsünün yanında (Ayarlar) ve bekleyen testin cümlesinin sonunda. */
export const DEVICE_BRIDGE_PARALLEL_NOTE =
  'iPhone ve Android testinin aynı anda koşması için "MCP anahtarım" ekranındaki komutu bir kez daha yapıştır.';

const DEVICE_QUEUE_PLACE: Record<DeviceBridgePlatform, string> = {
  android: "Android'de",
  ios: "iPhone'da",
};
const PLATFORM_SAID: Record<DeviceBridgePlatform, string> = { android: 'Android', ios: 'iPhone' };
const DEVICE_SAID: Record<DeviceBridgePlatform, string> = {
  android: 'Android cihazı',
  ios: 'iPhone',
};
/**
 * K-466: kişinin kendi bilgisayarında aynı platformda başka bir testi sürerken gelen test
 * reddedilmez, sırada bekler. Web, Claude (MCP), Slack ve imzalı izleme sayfası aynı cümleyi
 * gösterir; onu kanaldaki herkes ve bağlantıyı alan herkes okuduğu için içinde bilgisayarın ya da
 * öteki sohbetin adı geçmez (onlar `RunQueueState.device` alanındadır, yalnız sahibine gider).
 */
export function deviceQueueText(input: {
  /** Cihazı süren testin platformu; bilinmiyorsa null. */
  platform: DeviceBridgePlatform | null;
  /** Önünde bekleyen test sayısı (süren sayılmaz). */
  ahead: number;
  /** Önceki test durduruldu, ama cihazı hâlâ açılıyor (ya da uygulama kuruluyor). */
  stopped?: boolean;
  /** Beklemenin nedeni köprünün eski sürümü (`parallelAfterUpdate`). */
  afterUpdate?: boolean;
  /** Başlamış test, öteki platforma geçmek için bekliyor (`device.use`). */
  moving?: boolean;
  /**
   * K-469: bilgisayar bağlı ve boş, ama cihazlarını henüz bildirmedi: başka test sürmüyor, o
   * yüzden olağan cümle doğru olmazdı.
   */
  silent?: boolean;
  /**
   * K-469: beklenen bilgisayar bağlı değil ya da cihazı yok; `seconds` beklemenin üst süresi
   * (kalan değil: cümle her saniye yeniden yazılmaz).
   */
  away?: { seconds: number };
}): string {
  const moving = input.moving === true;
  const what = !moving
    ? 'Test'
    : input.platform === null
      ? 'Testin devamı'
      : `Testin ${PLATFORM_SAID[input.platform]} bölümü`;
  const then = moving ? 'sürer' : 'başlar';
  if (input.away !== undefined)
    return [
      `${what} sırada: bilgisayarın şu an bağlı değil ya da ${input.platform === null ? 'cihazı' : DEVICE_SAID[input.platform]} görünmüyor.`,
      `En çok ${input.away.seconds} saniye beklenir: dönerse test kendiliğinden ${then}, dönmezse bekleme biter ve nedeni söylenir.`,
    ].join(' ');
  if (input.silent === true)
    return [
      `${what} sırada: bilgisayarın bağlı ama cihazlarını henüz bildirmedi.`,
      ...(input.ahead > 0 ? [`Önünde ${input.ahead} test daha var.`] : []),
      `Bildirince kendiliğinden ${then}.`,
    ].join(' ');
  const stopped = input.stopped === true;
  const why = stopped
    ? `bilgisayarındaki ${input.platform === null ? 'cihaz' : DEVICE_SAID[input.platform]} hâlâ durdurulan test için hazırlanıyor.`
    : [
        'bilgisayarında',
        ...(input.platform === null ? [] : [DEVICE_QUEUE_PLACE[input.platform]]),
        'başka bir testin sürüyor.',
      ].join(' ');
  return [
    `${what} sırada: ${why}`,
    input.ahead > 0
      ? `Önünde ${input.ahead} test daha var; sırası gelince kendiliğinden ${then}.`
      : `${stopped ? 'Hazır olunca' : 'O bitince'} kendiliğinden ${then}.`,
    ...(input.afterUpdate === true ? [DEVICE_BRIDGE_PARALLEL_NOTE] : []),
  ].join(' ');
}

/**
 * K-469: bağlı bir bilgisayar, cihazlarını beklenen sürede (90 sn) hiç bildirmedi; sırada onu
 * bekleyen test bu cümleyle biter. Komutu yeniden yapıştırmak köprüyü baştan başlatır, o da
 * bildirir.
 */
export function deviceBridgeSilentText(computer: string | null): string {
  return `${computer?.trim() || 'Bilgisayarın'} Studio'ya bağlı ama cihazlarını bildirmedi. "MCP anahtarım" ekranındaki komutu yeniden yapıştır, sonra testi yeniden iste.`;
}

/**
 * K-469: `device.use` öteki platforma geçti, test uygulaması kurulamadı ve önceki cihaza dönüş
 * de olmadı: koşu iki nedeni birlikte taşıyan bu cümleyle engellenir.
 */
export function deviceBridgeNoReturnText(appMessage: string, backMessage: string): string {
  return `${appMessage} Önceki cihaza da dönülemedi: ${backMessage}`;
}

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

/**
 * K-394: modele giden redde, cümlenin yanında durur (kişiye gösterilmez). Cümledeki bilgisayarı
 * model Studio'nun çalıştığı makine sanmasın.
 */
export const DEVICE_BRIDGE_MODEL_NOTE =
  "Cümledeki bilgisayar kişinin kendi bilgisayarıdır; Studio'nun çalıştığı makine değildir.";

export function deviceBridgeText(
  code: DeviceBridgeNoticeCode,
  names: {
    device?: string | null;
    computer?: string | null;
    /** K-394: cihazı aranan bağlı bilgisayar sayısı; birden çoksa ad yerine hepsi söylenir. */
    computers?: number;
  } = {},
): string {
  const computer = names.computer?.trim() || '';
  const where =
    (names.computers ?? 1) > 1
      ? 'Bağlı bilgisayarlarında'
      : computer
        ? `${computer} üzerinde`
        : 'Bilgisayarında';
  return DEVICE_BRIDGE_TEXT[code]
    .replace('{ad}', () => names.device?.trim() || 'Cihaz')
    .replace('{bilgisayarda}', () => where)
    .replace('{bilgisayar}', () => computer || 'Bilgisayarın');
}

/**
 * 2. teslim: köprü işi `app` (`<appId> <sha256> <platform> <paket>`) sonucu. Köprü dosyayı
 * Studio'dan indirir, özetini denetler ve koşunun cihazına kurar; aynı dosya zaten kuruluysa
 * dokunmaz. Uygulamayı silmez, verisini temizlemez. Köprünün 3. sürümü test derlemesinde (hata
 * ayıklanabilir) daha eski sürüme de geçer, veri kalır; başarıda `detail`: uygulama önceden
 * kuruluysa `kept`, değilse `new`. Daha eski köprü boş bırakır.
 */
export const DeviceBridgeAppReason = z.enum([
  'download',
  'checksum',
  'signature',
  'older',
  'user_restricted',
  'space',
  'timeout',
  'system',
  'abi',
  'other',
]);
export type DeviceBridgeAppReason = z.infer<typeof DeviceBridgeAppReason>;

export const DeviceBridgeAppResult = z.object({
  status: z.enum(['present', 'installed', 'failed']),
  /** Tanınmayan neden `other` sayılır. */
  reason: DeviceBridgeAppReason.nullable().catch('other'),
  detail: z
    .string()
    .nullish()
    .transform((text) => (text ?? '').slice(0, 200)),
});
export type DeviceBridgeAppResult = z.infer<typeof DeviceBridgeAppResult>;

/** Kurulamayan test uygulaması için kişiye gösterilen cümle; koşu KOŞULAMADI ile biter. */
export const DEVICE_BRIDGE_APP_TEXT: Record<DeviceBridgeAppReason, string> = {
  download: 'Test uygulaması bilgisayarına indirilemedi. Bağlantını denetleyip testi yeniden iste.',
  checksum: 'Test uygulaması bilgisayarına indirilemedi. Bağlantını denetleyip testi yeniden iste.',
  signature:
    '{cihaz} üzerinde bu uygulamanın başka imzalı bir sürümü kurulu. Onu silip testi yeniden iste.',
  older:
    '{cihaz} üzerinde bu uygulamanın daha yeni bir sürümü kurulu. Onu silip testi yeniden iste.',
  user_restricted:
    'Telefon kuruluma izin vermedi. Telefon ekranındaki soruyu onayla ya da Geliştirici seçeneklerinde "USB üzerinden yükle"yi aç. Xiaomi bunun için SIM kart isteyebilir; Samsung\'da "Otomatik Engelleyici" kurulumu durdurabilir.',
  space: '{cihaz} üzerinde yer kalmamış.',
  timeout:
    'Kurulum zamanında bitmedi. {cihaz} ekranında bir soru varsa yanıtla, sonra testi yeniden iste.',
  system: 'Bu uygulama {cihaz} için uygun değil ({detail}).',
  abi: 'Bu uygulama {cihaz} için uygun değil ({detail}).',
  other: 'Test uygulaması kurulamadı: {detail}',
};

export function deviceBridgeAppText(
  reason: DeviceBridgeAppReason,
  names: { device?: string | null; detail?: string | null } = {},
): string {
  const detail = (names.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const text = DEVICE_BRIDGE_APP_TEXT[reason]
    .replace('{cihaz}', names.device?.trim() || 'Cihaz')
    .replace('{detail}', detail || 'neden bildirilmedi');
  return text;
}

export const DeviceBridgeComputer = z.object({
  computerId: z.string(),
  computer: z.string(),
  os: DeviceBridgeSessionRequest.shape.os,
  connected: z.boolean(),
  /** Bu bilgisayarda süren koşu var mı. */
  busy: z.boolean(),
  /** K-466: o an test süren platformlar. */
  busyPlatforms: z.array(DeviceBridgePlatform).optional(),
  /** K-466: bu bilgisayarda iPhone ve Android testi aynı anda koşar mı. */
  parallel: z.boolean().optional(),
  /**
   * K-466: aynı anda tek test koşmasının nedeni köprünün eski sürümü: kurulum komutu bir kez daha
   * yapıştırılınca iPhone ve Android aynı anda koşar.
   */
  parallelAfterUpdate: z.boolean().optional(),
  android: DeviceBridgePlatformState.nullable(),
  ios: DeviceBridgePlatformState.nullable(),
  starting: z.string().nullable(),
  iphonePlugged: z.boolean(),
  devices: z.array(DeviceBridgeDevice),
  connectedAt: z.string(),
});
export type DeviceBridgeComputer = z.infer<typeof DeviceBridgeComputer>;

/**
 * `GET /api/device-bridge?platform=…&kind=…` (K-391, bekleyen test): başlamayan mobil testin
 * istediği platform için "şimdi başlar mı" sorusu. İkisi de isteğe bağlı; verilmezse herhangi
 * bir platform. Değerler, başlamayan isteğin 409 yanıtındaki `deviceBridge.platform` ve
 * `deviceBridge.kind` ayrıntılarından alınır. Hazırlık platforma göre söylenir; cihaz türünü
 * (`virtual` / `real`) koşu başlarken köprü çözer.
 */
export const DeviceBridgeViewQuery = z.object({
  platform: z.enum(['android', 'ios', 'any']).optional(),
  kind: z.enum(['virtual', 'real', 'any']).optional(),
  /**
   * Düzeltme 8: sorulan bilgisayar (elle seçim). Verilirse `code` ve `message` yalnız o
   * bilgisayar için söylenir (bağlı değilse onun adıyla); `computers` yine kişinin hepsidir.
   */
  computerId: z.string().min(1).max(80).optional(),
});
export type DeviceBridgeViewQuery = z.infer<typeof DeviceBridgeViewQuery>;

/**
 * Düzeltme 8 (bekleyen test, varsayılan yol): bir ajan işi mobil test ajanına verirken köprü
 * "şimdi olmaz" derse `agent.run` çağrısının hata kodu. Tek satır, yalnız küçük harf ve alt
 * çizgi (`ToolErrorCode`): `device_wait_<platform>_<tür>_<köprü kodu>`. Web bu koddan aynı
 * "Cihaz hazır olunca başlat" denetimini gösterir; modele giden metinde kod yoktur.
 */
const DEVICE_WAIT_PREFIX = 'device_wait_';
export function deviceWaitCode(input: {
  code: DeviceBridgeNoticeCode;
  platform?: string | undefined;
  kind?: string | undefined;
}): string {
  const platform = DeviceBridgeViewQuery.shape.platform.unwrap().safeParse(input.platform);
  const kind = DeviceBridgeViewQuery.shape.kind.unwrap().safeParse(input.kind);
  return (
    DEVICE_WAIT_PREFIX +
    (platform.success ? platform.data : 'any') +
    '_' +
    (kind.success ? kind.data : 'any') +
    '_' +
    input.code
  );
}
export function parseDeviceWaitCode(text: string | null | undefined): {
  code: DeviceBridgeNoticeCode;
  platform: 'android' | 'ios' | 'any';
  kind: 'virtual' | 'real' | 'any';
} | null {
  const match = /^device_wait_(android|ios|any)_(virtual|real|any)_([a-z_]+)$/.exec(text ?? '');
  if (match === null) return null;
  const code = DeviceBridgeNoticeCode.safeParse(match[3]);
  return code.success
    ? {
        code: code.data,
        platform: match[1] as 'android' | 'ios' | 'any',
        kind: match[2] as 'virtual' | 'real' | 'any',
      }
    : null;
}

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
  /** Windows için aynısı (`…/install/windows`; `irm <adres> | iex`). */
  installWindows: z.string().nullable(),
});
export type DeviceBridgeView = z.infer<typeof DeviceBridgeView>;
