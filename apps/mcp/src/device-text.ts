/**
 * K-433: koşunun cihazının rapordaki yazılışı. Bu paket Studio'nun sözleşme paketini içe aktarmaz
 * (kendi başına derlenir); kural `@studio/contracts` içindeki `reportDeviceText` ile aynıdır ve
 * `test/device-text.test.ts` ikisini aynı girdilerle karşılaştırır: biri değişirse o test kırılır.
 */
type Json = Record<string, unknown>;

const VIRTUAL_DEVICE_WORD: Record<string, string> = {
  simulator: 'simülatör',
  emulator: 'emülatör',
};
const NAMES_VIRTUAL = /sim[uü]lat[oö]r|em[uü]lat[oö]r/;
const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS', android: 'Android' };

/** `iPhone 17 (simülatör), iOS 26.1`; gerçek cihazda tür yazılmaz, adı zaten söylüyorsa yinelenmez. */
export function reportDeviceText(
  device: { name: string; osVersion: string | null; kind: string },
  platformLabel: string,
): string {
  const word = VIRTUAL_DEVICE_WORD[device.kind];
  const said =
    NAMES_VIRTUAL.test(device.name.toLocaleLowerCase('tr-TR')) ||
    NAMES_VIRTUAL.test(device.name.toLowerCase());
  const name = word === undefined || said ? device.name : `${device.name} (${word})`;
  return device.osVersion === null ? name : `${name}, ${platformLabel} ${device.osVersion}`;
}

/**
 * Koşunun kayıtlı cihazları (`run.devices`), platform başına sonuncusu, tek metinde; kayıt yoksa
 * ya da okunamıyorsa null (çağıran eski yoluna, özet metinlerine döner).
 */
export function runDevicesText(devices: unknown): string | null {
  if (!Array.isArray(devices)) return null;
  const known = (devices as Json[]).filter(
    (d) =>
      d !== null &&
      typeof d === 'object' &&
      typeof d.name === 'string' &&
      d.name !== '' &&
      typeof d.platform === 'string' &&
      PLATFORM_LABEL[d.platform] !== undefined,
  );
  const texts = Object.keys(PLATFORM_LABEL).flatMap((platform) => {
    const device = known.filter((d) => d.platform === platform).at(-1);
    return device === undefined
      ? []
      : [
          reportDeviceText(
            {
              name: device.name as string,
              osVersion:
                typeof device.osVersion === 'string' && device.osVersion !== ''
                  ? device.osVersion
                  : null,
              kind: String(device.kind ?? ''),
            },
            PLATFORM_LABEL[platform]!,
          ),
        ];
  });
  return texts.length === 0 ? null : texts.join(' · ');
}
