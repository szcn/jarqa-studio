/**
 * K-379: the device bridge as the rest of Studio sees it: the hub, whose keys open it, and what
 * a mobile run of a person gets (the pinned mobile MCP server with the proxy in place of
 * `mobilecli`, and a token of the run's own).
 *
 * Only on a shared installation with personal MCP keys (`STUDIO_MCP_KEYS_FILE`): the bridge
 * signs in with the person's key. Elsewhere nothing here exists and a mobile run works as before.
 */
import { fileURLToPath } from 'node:url';
import type {
  DeviceBridgeDevice,
  DeviceBridgeNoticeCode,
  DeviceBridgePlatform,
  DeviceBridgeView,
} from '@studio/contracts';
import { DEVICE_BRIDGE_IPHONE_NOTE, deviceBridgeText } from '@studio/contracts';
import { AppError } from '../errors.ts';
import type { McpKeys } from '../identity/mcp-keys.ts';
import type { Logger } from '../logger.ts';
import type { ExternalMcpProfile, ExternalMcpServer } from '../providers/types.ts';
import { BRIDGE_MOBILE_TOOLS } from './allowlist.ts';
import { DeviceBridgeBlocked, DeviceBridgeHub } from './hub.ts';
import type { HubOptions, JobResult, RunDeviceKind, RunPlatform } from './hub.ts';

/** The server key of the mobile tool: its tools are `mcp__mobile__<tool>`, as they always were. */
export const BRIDGE_SERVER = 'mobile';
export const PROXY_PATH = fileURLToPath(new URL('./mobilecli-proxy.mjs', import.meta.url));
export const DEVICE_BRIDGE_PATH = '/api/device-bridge';
const MASK = String.fromCharCode(8226).repeat(6);

/**
 * A request as people type it: lower case (Turkish rules) and without Turkish letters, so
 * "SİMÜLATÖRDE", "simulatorde" and "simülatörde" read the same.
 */
function plain(text: string): string {
  const letters: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
  return text
    .toLocaleLowerCase('tr')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[çğıöşü]/g, (letter) => letters[letter] ?? letter);
}

/** Does a word of the text START with one of these? (A suffix may follow: "androidde".) */
const starts = (text: string, words: string): boolean =>
  new RegExp('(^|[^a-z0-9])(' + words + ')').test(text);

/**
 * The platform a request names; `any` when it names none. Both (Düzeltme 6): the run starts on
 * Android and moves to the other one itself (`device.use`).
 */
export function platformOf(text: string): RunPlatform {
  const said = plain(text);
  const ios = starts(said, 'ios|iphone|ipad|simulator');
  const android = starts(said, 'android|apk|emulator');
  return android ? 'android' : ios ? 'ios' : 'any';
}

/**
 * The kind of device a request names. Both or neither: empty (the bridge chooses), so "gerçek
 * cihaz yoksa emülatörde" works. "telefonda" alone does not mean a real phone (people say it of
 * an emulator too); "telefonumda" does.
 */
export function deviceKindOf(text: string): RunDeviceKind {
  const said = plain(text);
  const virtual = starts(said, 'emulator|simulator|sanal cihaz|sanal telefon|virtual device');
  const real = starts(
    said,
    'gercek (cihaz|telefon|android|iphone)|fiziksel|telefonum|takili telefon|real (device|phone)|physical',
  );
  return virtual === real ? '' : virtual ? 'virtual' : 'real';
}

/** A run that may not start; the message is the sentence shown to the person. */
export function blockedError(code: DeviceBridgeNoticeCode, message: string): AppError {
  return new AppError('conflict', 409, message, [{ path: 'deviceBridge', message: code }]);
}

export interface RunBridge {
  profile: ExternalMcpProfile;
  /** The lines the run's system prompt gets. */
  prompt: string;
  /** The device the run drives now (it may change with device.use); null before one is chosen. */
  device(): DeviceBridgeDevice | null;
  /** The run is over. */
  release(): void;
}

export interface DeviceBridgeOptions {
  keys: McpKeys;
  logger: Logger;
  /** `STUDIO_GUARDS` as it is now: the bridge works in skill mode only (guards off). */
  guards: () => 'on' | 'off';
  /** Studio's own loopback origin (known once listening). */
  origin: () => string;
  /** The mobile MCP server's command; default `mcp-server-mobile` (the image's). */
  mobileCommand?: string[];
  hub?: Partial<HubOptions>;
}

/** K-341: the mobile tools that may be handed a vault value (typed on the device). */
const VAULT_TOOLS = new Set(['mobile_type_keys']);

const PROMPT = [
  '- Cihaz bu makinede değil: buradaki adb, xcrun ve emülatör komutları onu görmez, deneme. Cihazla yalnız mobil araçlarla konuşursun. Uygulama kurma, uygulama verisini silme, pano, ekran videosu ve ekran görüntüsünü dosyaya kaydetme kapalıdır; bunları deneme.',
  '- Bir mobil araç cihaz köprüsünden ya da bilgisayarın bağlı olmadığından söz eden bir hata döndürürse yeniden deneme: hatadaki cümleyi kullanıcıya aynen ilet ve dur.',
  '- mobile_take_screenshot ile aldığın her ekran görüntüsü rapora kendiliğinden girer; ayrıca kaydetmen gerekmez. Raporda "görüntü kaydedilmedi" ya da "belirsiz görünebilir" gibi bir not yazma.',
  "- Doğrulama: beklenen sonucu mobile_list_elements_on_screen ile ölç, sonucu gör, sonraki çağrıda run.case (action: 'check', source: 'screen', contains / notContains) ile bağla; testi outcome vermeden kapat. Böylece rapor kararı ölçümden çıkar.",
  "- İki platform: iş öteki platformu da istiyorsa (istekte ya da Jira metninde) önce bir platformun testlerini bitir, sonra device.use aracıyla ({ platform: 'android' | 'ios' }) ötekine geç; ondan sonra mobil araçlar yeni cihazı sürer. Cihaz verilemezse araç bir cümle döndürür: o platformun testlerini o cümleyle engelli (blocked) yaz ve önceki cihazla sürdür. Kişiden Studio'da cihaz seçmesini isteme: öyle bir adım yok.",
  '- Son iletide dosya yolu (out/... gibi) yazma: kişi o klasörü göremez, rapor zaten koşu kartında.',
  '- Parolayı mobile_type_keys aracına {{secret:AD}} biçiminde ver (AD kasadaki girdinin adı); değer cihaza giderken yerine konur. Başka araca kasa değeri verilmez.',
];

export class DeviceBridge {
  readonly hub: DeviceBridgeHub;
  readonly keys: McpKeys;
  readonly #options: DeviceBridgeOptions;
  constructor(options: DeviceBridgeOptions) {
    this.#options = options;
    this.keys = options.keys;
    this.hub = new DeviceBridgeHub({
      keyAlive: (digest) => options.keys.holds(digest),
      onEvent: (event) => options.logger.info({ deviceBridge: event }, 'device bridge'),
      ...options.hub,
    });
  }

  view(userId: string, platform: RunPlatform = 'any'): Omit<DeviceBridgeView, 'installMac'> {
    const view = this.hub.view(userId, platform);
    // Guards on: no mobile test here, whatever is connected.
    return this.#options.guards() === 'on'
      ? { ...view, code: 'guards_on', message: deviceBridgeText('guards_on') }
      : view;
  }

  /** Guards on (no skill mode): a mobile run does not start here; the one sentence why. */
  guarded(): AppError | null {
    return this.#options.guards() === 'on'
      ? blockedError('guards_on', deviceBridgeText('guards_on'))
      : null;
  }

  /**
   * A mobile run of `userId`: one of that person's computers and the mobile server wired to it.
   * Throws (409, the sentence for the person) when none of their computers can take the run.
   */
  attach(input: {
    runId: string;
    userId: string;
    text: string;
    allowedOrigins: () => readonly string[];
    /** Masks the run's vault values in what the device shows back (screen list, logs). */
    mask?: (text: string) => string;
  }): RunBridge {
    let bound: { token: string; computer: string };
    try {
      bound = this.hub.bind({
        runId: input.runId,
        userId: input.userId,
        platform: platformOf(input.text),
        kind: deviceKindOf(input.text),
        allowedOrigins: input.allowedOrigins,
        ...(input.mask !== undefined ? { mask: input.mask } : {}),
      });
    } catch (error) {
      if (error instanceof DeviceBridgeBlocked) throw blockedError(error.code, error.message);
      throw error;
    }
    const { token } = bound;
    const hub = this.hub;
    const [command = 'mcp-server-mobile', ...args] = this.#options.mobileCommand ?? [];
    const origin = this.#options.origin;
    const runId = input.runId;
    const profile: ExternalMcpProfile = {
      names: [BRIDGE_SERVER],
      async launch() {
        // The bridge picks (and may start) the device now; a turn waits for it.
        await hub.prepare(runId);
        const server: ExternalMcpServer = {
          type: 'stdio',
          command,
          args,
          env: {
            MOBILECLI_PATH: PROXY_PATH,
            STUDIO_BRIDGE_EXEC_URL: origin() + DEVICE_BRIDGE_PATH + '/exec',
            STUDIO_BRIDGE_RUN_TOKEN: token,
            MOBILEMCP_DISABLE_TELEMETRY: '1',
            DO_NOT_TRACK: '1',
          },
        };
        return { [BRIDGE_SERVER]: server };
      },
      allows: (server, tool) => server === BRIDGE_SERVER && BRIDGE_MOBILE_TOOLS.includes(tool),
      mask: (text) => text.split(token).join(MASK),
      // K-341: the value is put in place by the skill-mode hook as the call leaves.
      vaultInput: (server, tool) => server === BRIDGE_SERVER && VAULT_TOOLS.has(tool),
    };
    return {
      profile,
      prompt: [
        '',
        '## Mobil cihaz (cihaz köprüsü)',
        '- Mobil araçlar (mcp__mobile__*) testi isteyen kişinin kendi bilgisayarındaki cihazı sürer (bilgisayar: ' +
          bound.computer.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 80) +
          '). Etkin cihazı Studio verir: mobile_list_available_devices yalnız onu gösterir.',
        ...PROMPT,
      ].join('\n'),
      device: () => hub.runInfo(runId)?.device ?? null,
      release: () => hub.release(runId),
    };
  }

  /** Düzeltme 6: the run moves to a device of the other platform (the device.use tool). */
  use(runId: string, platform: DeviceBridgePlatform) {
    return this.hub.use(runId, platform);
  }

  /** Is this run bound to somebody's computer? */
  bound(runId: string): boolean {
    return this.hub.runInfo(runId) !== null;
  }

  /** One call of the proxy in the image. Null: the token is nobody's. */
  exec(token: string | null, args: readonly string[]): Promise<JobResult | null> {
    return this.hub.exec(token, args);
  }

  /** What to tell the person about a run's device once it is chosen (or why there is none). */
  runNote(runId: string): string | null {
    const info = this.hub.runInfo(runId);
    if (info === null) return null;
    if (info.blocked !== null) return info.blocked.message;
    return info.iphoneNote ? DEVICE_BRIDGE_IPHONE_NOTE : null;
  }

  close(): void {
    this.hub.close();
  }
}

export { DeviceBridgeBlocked, DeviceBridgeHub } from './hub.ts';
