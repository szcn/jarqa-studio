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
  RunQueueState,
} from '@studio/contracts';
import {
  DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE,
  deviceBridgeText,
  deviceBridgeNoReturnText,
  deviceQueueText,
  newestPerPackage,
  pickApp,
  resolveAppRef,
} from '@studio/contracts';
import { AppError } from '../errors.ts';
import type { McpKeys } from '../identity/mcp-keys.ts';
import { issueKeyIn } from '../knowledge/anchor.ts';
import type { Logger } from '../logger.ts';
import type { BridgedDevice } from '../app-builds/types.ts';
import type { ExternalMcpProfile, ExternalMcpServer } from '../providers/types.ts';
import { BRIDGE_HIDDEN_MOBILE_TOOLS, BRIDGE_MOBILE_TOOLS } from './allowlist.ts';
import { DeviceBridgeBlocked, DeviceBridgeHub } from './hub.ts';
import type { AppOutcome, HubOptions, JobResult, RunDeviceKind, RunPlatform } from './hub.ts';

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

/** `work`, or the reason of `signal` when that comes first (the work itself goes on). */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => stopped.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** A run that may not start; the message is the sentence shown to the person. */
export function blockedError(
  code: DeviceBridgeNoticeCode,
  message: string,
  /** K-391 (bekleyen test): what the run asked for, so the screen can ask when it is ready. */
  asked?: { platform: RunPlatform; kind: string },
): AppError {
  return new AppError('conflict', 409, message, [
    { path: 'deviceBridge', message: code },
    ...(asked !== undefined
      ? [
          { path: 'deviceBridge.platform', message: asked.platform },
          { path: 'deviceBridge.kind', message: asked.kind === '' ? 'any' : asked.kind },
        ]
      : []),
  ]);
}

export interface RunBridge {
  profile: ExternalMcpProfile;
  /** The lines the run's system prompt gets. */
  prompt: string;
  /** Why the run cannot go on (the sentence for the person); null while it can. */
  blocked(): string | null;
  /** K-466: is the run in line for a device another test of the same person has? */
  waiting(): boolean;
  /**
   * Before the provider is asked: the run's turn in that line, then its device (chosen and, when
   * needed, started) and the test app on it. None of it is the provider's silence. Resolves when
   * the run has its device, will not get one (`blocked`), or was stopped (`signal`; the run's
   * end gives the device back). True: it stood in line.
   */
  prepare(signal: AbortSignal): Promise<boolean>;
  /** The version of the test app Studio put on the run's device of that platform; null: none. */
  appVersion(platform: DeviceBridgePlatform): string | null;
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
  /** 2. teslim: the uploaded test apps; absent or null: nothing is installed. */
  testApps?: () => TestAppsPort | null;
  /** K-413: can `app.acquire` find the build of a Jira issue here (definitions and a token)? */
  issueBuilds?: () => Promise<boolean>;
  /** K-466: the title of a conversation, for the sentence of a test that waits for its device. */
  titleOf?: (conversationId: string) => string | null;
}

/** 2. teslim: a test app as the run binding needs it (the store's record). */
export interface BridgeTestApp {
  id: string;
  platform: DeviceBridgePlatform;
  name: string;
  package: string;
  version: string;
  build: string;
  sha256: string;
  uploadedBy: string | null;
}

export interface TestAppsPort {
  get(id: string): BridgeTestApp | null;
  /** Every stored app, newest first. */
  list(): BridgeTestApp[];
}

/** K-391: the computer, device and test app a person chose for a conversation's mobile test. */
export interface DeviceChoice {
  computerId: string;
  deviceId?: string | undefined;
  /** Düzeltme 8: at most one per platform. */
  appIds?: readonly string[] | undefined;
}

/** A device id as the bridge and the allow-list take it. */
export const isDeviceRef = (text: string): boolean =>
  /^@?[A-Za-z0-9][A-Za-z0-9._:@#/=+-]{0,199}$/.test(text);

/**
 * What became of a platform's test app in a run. `app` null: none was installed, because none
 * is uploaded for the platform or (`listed`) because several are and the request names none.
 */
interface AppNote {
  app: BridgeTestApp | null;
  outcome: AppOutcome | null;
  listed?: BridgeTestApp[];
  /** K-413: nothing yet, because the request names a Jira issue, whose own build comes first. */
  issue?: boolean;
}

/** What a move to the other platform came to (`DeviceBridge.use`). */
type Moved =
  /** `note` (K-431): what the model must know about the device it was given; null: nothing. */
  | { ok: true; device: DeviceBridgeDevice; app: string | null; note: string | null }
  | {
      ok: false;
      code: DeviceBridgeNoticeCode;
      message: string;
      unknownApp?: true;
      /**
       * K-469: the app could not be installed and the way back failed too: the run is not on the
       * device it had, and is blocked with `message`.
       */
      stranded?: true;
    };

interface RunApps {
  /** The apps chosen for the run by hand (at most one per platform). */
  appIds: readonly string[];
  /** The request, for the app it names (Düzeltme 8). */
  text: string;
  asked: Map<DeviceBridgePlatform, Promise<AppNote>>;
  done: Map<DeviceBridgePlatform, AppNote>;
}

const PLATFORM_LABEL = { android: 'Android', ios: 'iOS' } as const;
/** A value read from an uploaded file, as it may stand in a prompt: no line breaks, no markup. */
const safe = (text: string, max: number): string =>
  text
    .replace(/[^\p{L}\p{N} ._()+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** The prompt's line about a platform's test app (K-391). */
const describeApp = (app: BridgeTestApp): string =>
  `${safe(app.name, 80)}, paket ${safe(app.package, 120)}, sürüm ${safe(app.version, 40)} (${safe(app.build, 30)})`;

export function appLine(platform: DeviceBridgePlatform, note: AppNote): string {
  const label = PLATFORM_LABEL[platform];
  if (note.issue === true)
    return (
      `- Test uygulaması (${label}): istekte Jira işi var, henüz hiçbir şey kurulmadı. app.acquire sunuluyorsa önce onunla işin kendi test build'ini kur.` +
      (note.listed === undefined
        ? ''
        : ` İşin build'i yoksa Studio'da yüklü olanı device.use ile kurdur ({ platform: '${platform}', app: 'ad, paket ya da kimlik' }): ${note.listed.map(describeApp).join('; ')}.`)
    );
  if (note.listed !== undefined && note.listed.length > 0)
    return (
      `- Test uygulaması (${label}): Studio'da bu platform için birden çok uygulama yüklü ve istekte hiçbirinin adı geçmiyor; hiçbiri kurulmadı. Studio'da yüklü: ` +
      note.listed.map(describeApp).join('; ') +
      `. İşi okuyunca (ör. Jira kaydı) hangisinin test edileceği belli olursa onu device.use ile kurdur ({ platform: '${platform}', app: 'ad, paket ya da kimlik' }). Test cihazda zaten kurulu başka bir uygulama içinse hiçbirini kurdurma.`
    );
  if (note.app === null || note.outcome === null)
    return `- Test uygulaması (${label}): Studio'da bu platform için yüklü test uygulaması yok; cihazda kurulu olan kullanılır.`;
  const app = note.app;
  const what = describeApp(app) + (app.uploadedBy ? `, yükleyen ${safe(app.uploadedBy, 60)}` : '');
  if (note.outcome.status === 'failed')
    return `- Test uygulaması (${label}): ${what}. Cihaza KURULAMADI: ${note.outcome.message}`;
  return `- Test uygulaması (${label}): ${what}. ${note.outcome.status === 'installed' ? 'Studio cihaza kurdu' : 'Cihazda zaten kuruluydu'}; sen kurma, test bu uygulama içinse bu paketi aç.`;
}

/** K-341: the mobile tools that may be handed a vault value (typed on the device). */
const VAULT_TOOLS = new Set(['mobile_type_keys']);

const PROMPT = [
  '- Cihaz bu makinede değil: buradaki adb, xcrun ve emülatör komutları onu görmez, deneme. Cihazla yalnız mobil araçlarla konuşursun. Uygulama verisini silme, pano, ekran videosu ve ekran görüntüsünü dosyaya kaydetme kapalıdır; bunları deneme. Uygulamayı mobil araçla kurma: yalnız app.acquire (Jira işinden bulunan test build) ve device.use (Studio içinde yüklü test uygulaması) kurar.',
  '- Bir mobil araç cihaz köprüsünden ya da bilgisayarın bağlı olmadığından söz eden bir hata döndürürse yeniden deneme: hatadaki cümleyi kullanıcıya aynen ilet ve dur.',
  '- Araç zaman aşımı ya da bağlantı hatası verirse ekranı yeniden oku; bağlantı 90 saniye içinde dönebilir, hemen engelli yazma.',
  '- mobile_batch_commands yok; adımları tek tek gönder.',
  '- mobile_take_screenshot ile aldığın her ekran görüntüsü rapora kendiliğinden girer; ayrıca kaydetmen gerekmez. Raporda "görüntü kaydedilmedi" ya da "belirsiz görünebilir" gibi bir not yazma.',
  "- Doğrulama: beklenen sonucu mobile_list_elements_on_screen ile ölç, sonucu gör, sonraki çağrıda run.case (action: 'check', source: 'screen', contains / notContains) ile bağla; testi outcome vermeden kapat. Böylece rapor kararı ölçümden çıkar.",
  "- İki platform: iş öteki platformu da istiyorsa (istekte ya da Jira metninde) önce bir platformun testlerini bitir, sonra device.use aracıyla ({ platform: 'android' | 'ios' }) ötekine geç; ondan sonra mobil araçlar yeni cihazı sürer. O platformda kişinin başka bir testi sürüyorsa araç sırası gelene kadar bekler (uzun sürebilir); yeniden çağırma. Cihaz verilemezse araç bir cümle döndürür: o platformun testlerini o cümleyle engelli (blocked) yaz ve önceki cihazla sürdür. Kişiden Studio'da cihaz seçmesini isteme: öyle bir adım yok.",
  '- Son iletide dosya yolu (out/... gibi) yazma: kişi o klasörü göremez, rapor zaten koşu kartında.',
  '- Parolayı mobile_type_keys aracına {{secret:AD}} biçiminde ver (AD kasadaki girdinin adı); değer cihaza giderken yerine konur. Başka araca kasa değeri verilmez.',
];

export class DeviceBridge {
  readonly hub: DeviceBridgeHub;
  readonly keys: McpKeys;
  readonly #options: DeviceBridgeOptions;
  readonly #apps = new Map<string, RunApps>();
  /** The last move of a run that is still on its way (`use`). */
  readonly #moves = new Map<string, Promise<void>>();
  readonly #choices = new Map<string, DeviceChoice>();
  readonly #lineListeners = new Set<() => void>();
  constructor(options: DeviceBridgeOptions) {
    this.#options = options;
    this.keys = options.keys;
    this.hub = new DeviceBridgeHub({
      keyAlive: (digest) => options.keys.holds(digest),
      onEvent: (event) =>
        // K-469: a part that was left held by a run that no longer exists should never happen.
        options.logger[event.type === 'stale' ? 'warn' : 'info'](
          { deviceBridge: event },
          'device bridge',
        ),
      onLine: () => {
        for (const listener of this.#lineListeners) listener();
      },
      ...options.hub,
    });
  }

  view(
    userId: string,
    platform: RunPlatform = 'any',
    /** Düzeltme 8: the sentence is about this computer alone. */
    computerId?: string,
  ): Omit<DeviceBridgeView, 'installMac' | 'installWindows'> {
    const view = this.hub.view(userId, platform, computerId);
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
   * K-391: the refusal `attach` would throw for this person and text right now (guards, no
   * computer, no device), without binding anything. Asked before a conversation is stored.
   */
  precheck(input: {
    userId: string;
    text: string;
    computerId?: string | undefined;
    deviceId?: string | undefined;
  }): AppError | null {
    const guarded = this.guarded();
    if (guarded !== null) return guarded;
    const platform = platformOf(input.text);
    const refused = this.hub.refusal(input.userId, {
      platform: input.deviceId ? 'any' : platform,
      kind: input.deviceId ? '' : deviceKindOf(input.text),
      deviceId: input.deviceId ?? '',
      machineId: input.computerId,
    });
    return refused === null
      ? null
      : blockedError(refused.code, refused.message, {
          platform,
          kind: deviceKindOf(input.text),
        });
  }

  /**
   * A mobile run of `userId`: one of that person's computers and the mobile server wired to it.
   * K-466: while another test of theirs has the device, the run is in line (`waiting`, `turn`).
   * Throws (409, the sentence for the person) when none of their computers can take the run.
   */
  attach(input: {
    runId: string;
    userId: string;
    /** K-466: the conversation the run works in, for the line. */
    conversationId?: string | undefined;
    text: string;
    allowedOrigins: () => readonly string[];
    /** Masks the run's vault values in what the device shows back (screen list, logs). */
    mask?: (text: string) => string;
    /** The test apps chosen by hand (at most one per platform); absent: Studio's own rule. */
    appIds?: readonly string[] | undefined;
    /** 2. teslim: the computer (and the device on it) chosen by hand. */
    computerId?: string | undefined;
    deviceId?: string | undefined;
  }): RunBridge {
    let bound: { token: string; computer: string };
    try {
      bound = this.hub.bind({
        runId: input.runId,
        userId: input.userId,
        conversationId: input.conversationId,
        platform: platformOf(input.text),
        kind: deviceKindOf(input.text),
        allowedOrigins: input.allowedOrigins,
        ...(input.mask !== undefined ? { mask: input.mask } : {}),
        computerId: input.computerId,
        deviceId: input.deviceId,
      });
    } catch (error) {
      if (error instanceof DeviceBridgeBlocked)
        throw blockedError(error.code, error.message, {
          platform: platformOf(input.text),
          kind: deviceKindOf(input.text),
        });
      throw error;
    }
    const { token } = bound;
    /** A computer's name as it may stand in a prompt. */
    const shown = (name: string): string => name.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 80);
    const hub = this.hub;
    const [command = 'mcp-server-mobile', ...args] = this.#options.mobileCommand ?? [];
    const origin = this.#options.origin;
    const runId = input.runId;
    this.#apps.set(runId, {
      appIds: input.appIds ?? [],
      text: input.text,
      asked: new Map(),
      done: new Map(),
    });
    const apps = this.#apps;
    /**
     * The device, then the test app on it, once: before the provider is asked (`prepare`), and
     * waited for by `launch` too. An app that cannot be installed ends the run: the mobile tools
     * answer with the sentence for the person.
     */
    let given: Promise<void> | null = null;
    const ready = (): Promise<void> =>
      (given ??= (async () => {
        await hub.prepare(runId);
        const info = hub.runInfo(runId);
        if (info === null || info.blocked !== null || info.device === null) return;
        const note = await this.#ensureApp(runId, info.device.platform);
        if (note.outcome?.status === 'failed') hub.block(runId, 'app_failed', note.outcome.message);
      })());
    const profile: ExternalMcpProfile = {
      names: [BRIDGE_SERVER],
      async launch() {
        await ready();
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
      // Düzeltme 8: what is refused anyway is not shown to the model at all (the mobile server's
      // own guidance recommends one of them, and every run spent its first call on it).
      hidden: BRIDGE_HIDDEN_MOBILE_TOOLS.map((tool) => `mcp__${BRIDGE_SERVER}__${tool}`),
      mask: (text) => text.split(token).join(MASK),
      // Known only once the device is chosen and the app is on it: read after `launch`.
      promptAfterLaunch: () => {
        const info = hub.runInfo(runId);
        const notes = [
          // K-431: a real device was asked for and the run is on the iPhone simulator: the model
          // is told, and told to say so first.
          ...(info?.realOnSimulator === true ? [DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE] : []),
          // K-466: the run waited, and another of the person's computers came free first.
          ...(info !== null && info.computer !== bound.computer
            ? [`Test sırada bekledi ve başka bir bilgisayarda başladı: ${shown(info.computer)}.`]
            : []),
        ];
        const device =
          notes.length > 0
            ? ['', '## Cihaz notu (cihaz köprüsü)', ...notes.map((note) => '- ' + note)]
            : [];
        const done = apps.get(runId)?.done;
        if (done === undefined || done.size === 0) return device.join('\n');
        const lines = [
          ...device,
          '',
          '## Test uygulaması (cihaz köprüsü)',
          ...[...done].map(([platform, note]) => appLine(platform, note)),
        ];
        if ([...done.values()].some((note) => note.outcome?.status === 'failed'))
          lines.push(
            '- Test uygulaması kurulamadığı için bu koşu yapılamaz: yukarıdaki cümleyi kullanıcıya aynen ilet, açık koşu varsa run.finish ile blocked kapat ve dur.',
          );
        return lines.join('\n');
      },
      // K-341: the value is put in place by the skill-mode hook as the call leaves.
      vaultInput: (server, tool) => server === BRIDGE_SERVER && VAULT_TOOLS.has(tool),
    };
    return {
      profile,
      prompt: [
        '',
        '## Mobil cihaz (cihaz köprüsü)',
        '- Mobil araçlar (mcp__mobile__*) testi isteyen kişinin kendi bilgisayarındaki cihazı sürer (bilgisayar: ' +
          shown(bound.computer) +
          '). Etkin cihazı Studio verir: mobile_list_available_devices yalnız onu gösterir.',
        ...PROMPT,
      ].join('\n'),
      device: () => hub.runInfo(runId)?.device ?? null,
      blocked: () => hub.runInfo(runId)?.blocked?.message ?? null,
      waiting: () => hub.waiting(runId),
      prepare: async (signal) => {
        try {
          // Stopped: the run ends, and its end gives the device, or its place in line, back.
          await unlessAborted(ready(), signal);
        } catch (err) {
          // Not stopped: `launch` meets the same error, and the provider goes on without a device.
          if (!signal.aborted)
            this.#options.logger.warn(
              { runId, errorName: err instanceof Error ? err.name : typeof err },
              'the device of a mobile run could not be prepared',
            );
        }
        return hub.runInfo(runId)?.waited === true;
      },
      appVersion: (platform) => {
        const note = apps.get(runId)?.done.get(platform);
        // Düzeltme 8: only once the run really opened that package; an app that was put on
        // the device and never used is not "the version under test".
        return note !== undefined &&
          note.app !== null &&
          note.outcome !== null &&
          note.outcome.status !== 'failed' &&
          hub.launched(runId, platform, note.app.package)
          ? `${note.app.version} (${note.app.build})`
          : null;
      },
      release: () => {
        apps.delete(runId);
        hub.release(runId);
      },
    };
  }

  /** K-466: called when a place in the line may have changed; returns the remover. */
  onLine(listener: () => void): () => void {
    this.#lineListeners.add(listener);
    return () => this.#lineListeners.delete(listener);
  }

  /** K-466: the conversations whose test waits for a device. */
  waitingConversations(): string[] {
    return this.hub.waitingConversations();
  }

  /** K-466: where this conversation's test stands in the line for a device; null: it does not. */
  queueOf(conversationId: string): RunQueueState | null {
    // K-469: nothing could take it as things stand (the computer or the device is away): that is
    // said first, also while another test still runs there, because this wait has an end.
    const away = this.hub.absenceOf(conversationId);
    if (away !== null)
      return {
        ahead: away.ahead,
        running: 1,
        limit: 1,
        since: away.since,
        reason: 'device',
        device: { platform: away.platform, computer: away.computer, holder: null },
        message: deviceQueueText({
          platform: away.platform,
          ahead: away.ahead,
          moving: away.moving,
          away: { seconds: away.seconds },
        }),
      };
    const line = this.hub.lineOf(conversationId);
    if (line === null) return null;
    const { ahead, since, computer, platform, stopped, afterUpdate, moving, silent } = line;
    const holder = line.holder.conversationId;
    const title = holder === null ? null : (this.#options.titleOf?.(holder) ?? null);
    return {
      ahead,
      running: 1,
      limit: 1,
      since,
      reason: 'device',
      device: {
        platform,
        computer,
        holder: holder === null ? null : { conversationId: holder, title: title ?? '' },
      },
      message: deviceQueueText({
        platform: line.holder.platform ?? (stopped ? null : platform),
        ahead,
        stopped,
        afterUpdate,
        moving,
        // K-469: no other test runs there, so the line's usual sentence would not be true.
        ...(silent === true ? { silent } : {}),
      }),
    };
  }

  /**
   * K-391 (elle seçim): what the person chose for a conversation's mobile test. Kept in memory
   * (a restart forgets it: the run then gets what Studio chooses), the newest thousand.
   */
  choose(conversationId: string, choice: DeviceChoice): void {
    this.#choices.delete(conversationId);
    this.#choices.set(conversationId, choice);
    if (this.#choices.size > 1000)
      for (const oldest of this.#choices.keys()) {
        this.#choices.delete(oldest);
        break;
      }
  }

  choiceOf(conversationId: string): DeviceChoice | null {
    return this.#choices.get(conversationId) ?? null;
  }

  /**
   * Düzeltme 8: what the agent that hands the work out (it has no device of its own) is told
   * about this person's mobile tests, so that "Notes'u test et" is not taken for a web page:
   * the choice made by hand, or else the names of the uploaded apps. Empty: nothing to tell.
   */
  dispatchNote(input: { userId: string; conversationId: string }): string {
    const rule =
      'Bu bir mobil testtir: işi mobil test yapan ajana ver; web adresi sorma, tarayıcı testi başlatma.';
    const stored = this.#stored();
    const named = (app: BridgeTestApp): string =>
      `${safe(app.name, 80)} ${safe(app.version, 40)} (${PLATFORM_LABEL[app.platform]})`;
    const choice = this.choiceOf(input.conversationId);
    if (choice !== null) {
      const computer = this.hub
        .view(input.userId)
        .computers.find((item) => item.computerId === choice.computerId);
      const device = computer?.devices.find((item) => item.id === choice.deviceId);
      const where =
        device !== undefined
          ? `${safe(device.name, 80)} (${PLATFORM_LABEL[device.platform]}${device.osVersion ? ' ' + safe(device.osVersion, 20) : ''})`
          : computer !== undefined
            ? `${safe(computer.computer, 80)} bilgisayarındaki cihaz`
            : 'kendi bilgisayarındaki cihaz';
      const apps = stored.filter((app) => (choice.appIds ?? []).includes(app.id)).map(named);
      return [
        '',
        '## Mobil test (kişinin seçimi)',
        `- Kişi bu sohbetin mobil testi için cihaz seçti: ${where}${apps.length > 0 ? '; test uygulaması: ' + apps.join(', ') : ''}. ${rule}`,
      ].join('\n');
    }
    if (stored.length === 0 || !this.hub.known(input.userId)) return '';
    const names = newestPerPackage(stored)
      .slice(0, 10)
      .map((app) => `${safe(app.name, 80)} (${PLATFORM_LABEL[app.platform]})`);
    return [
      '',
      '## Mobil uygulamalar (cihaz köprüsü)',
      `- Kişinin bilgisayarı Studio'ya bağlı ve Studio'da şu test uygulamaları yüklü: ${names.join(', ')}. İstek bunlardan birini adıyla anıyorsa: ${rule}`,
    ].join('\n');
  }

  /**
   * Düzeltme 6: the run moves to a device of the other platform (the device.use tool). K-466: one
   * move of a run at a time, with its app and its way back: until it is over both parts of the
   * computer are the run's, and a second one that ended the first would give one of them away.
   */
  use(
    runId: string,
    platform: DeviceBridgePlatform,
    /** Düzeltme 8: the test app to put on that device (name, package or id); empty: the rule. */
    appRef = '',
  ): Promise<Moved> {
    const before = this.#moves.get(runId) ?? Promise.resolve();
    const move = before.then(() => this.#move(runId, platform, appRef));
    const over = move.then(
      () => undefined,
      () => undefined,
    );
    this.#moves.set(runId, over);
    void over.then(() => {
      if (this.#moves.get(runId) === over) this.#moves.delete(runId);
    });
    return move;
  }

  async #move(runId: string, platform: DeviceBridgePlatform, appRef: string): Promise<Moved> {
    let asked: BridgeTestApp | null = null;
    if (appRef.trim() !== '') {
      // Known before anything moves: a word that names no app does not cost the run its device.
      const stored = this.#stored().filter((app) => app.platform === platform);
      const found = resolveAppRef(stored, appRef);
      if (!found.ok) {
        const listed = (found.candidates.length > 0 ? found.candidates : newestPerPackage(stored))
          .slice(0, 10)
          .map(describeApp)
          .join('; ');
        return {
          ok: false,
          code: 'app_failed',
          unknownApp: true,
          message:
            (found.candidates.length > 0
              ? `"${safe(appRef, 80)}" birden çok uygulamaya uyuyor.`
              : `Studio'da ${PLATFORM_LABEL[platform]} için "${safe(appRef, 80)}" adında yüklü test uygulaması yok.`) +
            (listed === '' ? '' : ` Studio'da yüklü: ${listed}.`),
        };
      }
      asked = found.apps[0] ?? null;
    }
    const before = this.hub.runInfo(runId)?.device ?? null;
    try {
      const got = await this.hub.use(runId, platform);
      if (!got.ok) return got;
      // 2. teslim: that platform's test app by the same rule. When it cannot be installed the run
      // goes back to the device it had: that platform's tests are blocked, the run is not.
      const note = await this.#ensureApp(runId, platform, asked);
      if (note.outcome?.status !== 'failed')
        return {
          ...got,
          app: this.#apps.has(runId) ? appLine(platform, note) : null,
          note:
            this.hub.runInfo(runId)?.realOnSimulator === true
              ? DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE
              : null,
        };
      if (before !== null && before.id !== got.device.id) {
        const back = await this.hub.use(runId, before.platform, before.id);
        // K-469: the way back failed too (the device it had is gone, or its part is away). The
        // run is then not "on the device it had": it has one without the app, or none. Saying
        // otherwise would let the model drive the wrong device, so the run is blocked with what
        // happened. A run that was stopped meanwhile needs no sentence.
        if (!back.ok && this.hub.bound(runId)) {
          const message = deviceBridgeNoReturnText(note.outcome.message, back.message);
          this.hub.block(runId, 'app_failed', message);
          return { ok: false, code: 'app_failed', message, stranded: true };
        }
      }
      return { ok: false, code: 'app_failed', message: note.outcome.message };
    } finally {
      // K-466: now it is known where the run stays; the other part may go to a run in line.
      this.hub.settle(runId);
    }
  }

  /**
   * K-413: the device a run drives, for a mobile build that `app.acquire` found. The file goes
   * to the person's computer by the same job as an uploaded test app, and only to that computer.
   * Null: no bridge drives this run.
   */
  buildDevice(runId: string): BridgedDevice | null {
    const info = this.hub.runInfo(runId);
    if (info === null) return null;
    const { device } = info;
    const blocked =
      info.blocked?.message ?? (device === null ? deviceBridgeText('device_gone') : null);
    return {
      name: device?.name ?? null,
      platform: device?.platform ?? null,
      blocked,
      install: async (
        { id, file, sha256, title, packageName, versionName, versionCode },
        signal,
      ) => {
        const app: BridgeTestApp = {
          id,
          platform: 'android',
          name: title,
          package: packageName,
          version: versionName,
          build: versionCode,
          sha256,
          uploadedBy: null,
        };
        const outcome = await unlessAborted(
          this.hub.installApp(runId, {
            id,
            sha256,
            platform: app.platform,
            package: packageName,
            file,
          }),
          signal,
        );
        const state = this.#apps.get(runId);
        if (outcome.status !== 'failed' && state !== undefined) {
          // From here on this is the platform's app: a later `device.use` keeps it, and its
          // version is the tested one once the run opens it.
          const note: AppNote = { app, outcome };
          state.asked.set(app.platform, Promise.resolve(note));
          state.done.set(app.platform, note);
        }
        return outcome;
      },
    };
  }

  /** Every stored test app, newest first; nothing when they cannot be read. */
  #stored(): BridgeTestApp[] {
    try {
      return this.#options.testApps?.()?.list() ?? [];
    } catch (err) {
      this.#options.logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err },
        'test apps could not be read',
      );
      return [];
    }
  }

  /**
   * Which app a platform's device gets in a run, and its installation; once per run unless the
   * agent asks for one by name (`asked`, the device.use tool). Düzeltme 8, in this order: the
   * one chosen by hand; the one the request names; the only one there is; else none, and the
   * prompt carries the list.
   */
  #ensureApp(
    runId: string,
    platform: DeviceBridgePlatform,
    asked: BridgeTestApp | null = null,
  ): Promise<AppNote> {
    const state = this.#apps.get(runId);
    if (state === undefined) return Promise.resolve({ app: null, outcome: null });
    const known = state.asked.get(platform);
    if (known !== undefined && asked === null) return known;
    const run = (async (): Promise<AppNote> => {
      let app: BridgeTestApp | null = asked;
      let listed: BridgeTestApp[] | undefined;
      // K-413: the build of the issue in the request comes before an app nobody asked for.
      let issue = false;
      if (app === null) {
        const picked = pickApp(
          this.#stored().filter((stored) => stored.platform === platform),
          { chosenIds: state.appIds, text: state.text },
        );
        if (picked.kind === 'open') listed = picked.listed;
        issue =
          platform === 'android' &&
          !(picked.kind === 'app' && picked.why !== 'only') &&
          issueKeyIn(state.text) !== null &&
          (await this.#options.issueBuilds?.()) === true;
        if (picked.kind === 'app' && !issue) app = picked.app;
        else if (picked.kind === 'app') listed = [picked.app];
      }
      const outcome =
        app === null
          ? null
          : await this.hub.installApp(runId, {
              id: app.id,
              sha256: app.sha256,
              platform,
              package: app.package,
            });
      const note: AppNote = {
        app,
        outcome,
        ...(listed !== undefined ? { listed } : {}),
        ...(issue ? { issue } : {}),
      };
      state.done.set(platform, note);
      return note;
    })();
    state.asked.set(platform, run);
    return run;
  }

  /** Is this run bound to somebody's computer? */
  bound(runId: string): boolean {
    return this.hub.runInfo(runId) !== null;
  }

  /** One call of the proxy in the image. Null: the token is nobody's. */
  exec(token: string | null, args: readonly string[]): Promise<JobResult | null> {
    return this.hub.exec(token, args);
  }

  close(): void {
    this.hub.close();
  }
}

export { DeviceBridgeBlocked, DeviceBridgeHub } from './hub.ts';
