/**
 * Finding `adb` and the devices it lists (shared with the live view, `agents/skill-frames.ts`),
 * and installing a mobile build on an emulator or a phone (`docs/APP-BUILDS.md`).
 *
 * - `adb` is always run with an argument array, never through a shell. `adb shell` is different on
 *   the other side: it joins its arguments and the DEVICE's shell reads the line. Only fixed words,
 *   a package name (`APP_PACKAGE_PATTERN` has no character a shell acts on) and a file path that
 *   matched `INSTALLED_FILE`, in single quotes, are sent there.
 * - Only emulators and phones on a USB cable are touched. What a device is comes from its own
 *   properties, not from its name: an emulator can be listed as `127.0.0.1:5555`, and also twice. One
 *   whose properties cannot be read is neither.
 * - A phone is somebody's: nothing is ever removed from it, neither the app nor its data (K-365).
 *   When only that would help, the installation stops and says what its owner has to do.
 * - What `adb` prints stays here. A failed installation names the local file, and a device's output
 *   is not Studio's to repeat: results carry a code and a short reason only.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppAcquireCode, AppBuildWarningCode, AppPhoneReason } from '@studio/contracts';

/** A device identifier as `adb -s` takes it (a serial, `emulator-5554`, `host:port`). */
export const ADB_DEVICE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const MAX_TRACKED = 500;

export function findAdb(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    env.STUDIO_ADB_PATH,
    ...(env.ANDROID_HOME ? [path.join(env.ANDROID_HOME, 'platform-tools', 'adb')] : []),
    ...(env.ANDROID_SDK_ROOT ? [path.join(env.ANDROID_SDK_ROOT, 'platform-tools', 'adb')] : []),
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', 'adb'),
    ...(env.PATH ?? '').split(path.delimiter).map((dir) => (dir ? path.join(dir, 'adb') : '')),
  ];
  for (const candidate of candidates)
    if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
  return null;
}

/** The serials `adb devices` lists in this state; `device` is ready. */
const connected = (listed: string, state = 'device'): string[] =>
  listed
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[1] === state && ADB_DEVICE.test(parts[0] ?? ''))
    .map((parts) => parts[0]!);

/** AVD names are compared without regard to case, and a space is as good as an underscore. */
const plain = (name: string): string => name.trim().replace(/[ _]/g, '_').toLowerCase();

/** Device names as the mobile tools give them → `adb` serials. */
export class AdbSerials {
  readonly #adb: string | null;
  readonly #now: () => number;
  /** Device name → `adb` serial, looked up again after half a minute. */
  readonly #serials = new Map<string, { serial: string | null; at: number }>();

  constructor(adb: string | null, now: () => number) {
    this.#adb = adb;
    this.#now = now;
  }

  #adbText(args: string[]): Promise<string | null> {
    const adb = this.#adb;
    if (adb === null) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(
        adb,
        args,
        { encoding: 'utf8', timeout: 4000, maxBuffer: 200_000 },
        (error, stdout) => resolve(error ? null : stdout),
      );
    });
  }

  /**
   * The `adb` serial of a device as the run's mobile tools name it: the serial itself, or (the
   * `mobile` connection names an emulator by its AVD) the running emulator with that AVD name.
   */
  async serialOf(device: string): Promise<string | null> {
    const known = this.#serials.get(device);
    if (known !== undefined && this.#now() - known.at < 30_000) return known.serial;
    const listed = await this.#adbText(['devices']);
    if (listed === null) return null;
    const serials = connected(listed);
    let serial: string | null = serials.includes(device) ? device : null;
    if (serial === null)
      for (const candidate of serials.filter((id) => id.startsWith('emulator-'))) {
        const avd = await this.#adbText([
          '-s',
          candidate,
          'shell',
          'getprop',
          'ro.boot.qemu.avd_name',
        ]);
        if (avd !== null && plain(avd) !== '' && plain(avd) === plain(device)) {
          serial = candidate;
          break;
        }
      }
    this.#serials.set(device, { serial, at: this.#now() });
    while (this.#serials.size > MAX_TRACKED)
      this.#serials.delete(this.#serials.keys().next().value!);
    return serial;
  }
}

/* ------------------------------------------------------------------- installing */

/** The end of an `adb` process; `code` is null when it did not start or was stopped. */
interface Output {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Stopped because its time was over. */
  timedOut: boolean;
}

const COMMAND_MS = 15_000;
const INSTALL_MS = 180_000;
const OUTPUT_MAX = 200_000;
/** After this long a process that was asked to stop is killed. */
const STOP_MS = 2000;

/**
 * Runs `adb` once. Throws only when `signal` is aborted, and then after the process has ended: the
 * caller may let go of the device. Everything else is an `Output`.
 */
async function runAdb(
  adb: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  timeoutMs = COMMAND_MS,
): Promise<Output> {
  signal?.throwIfAborted();
  const output = await new Promise<Output>((resolve) => {
    const child = spawn(adb, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const text = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr'] as const)
      child[name].setEncoding('utf8').on('data', (chunk: string) => {
        if (text[name].length < OUTPUT_MAX) text[name] += chunk;
      });
    let killer: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (killer !== undefined) return;
      child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const end = (code: number | null): void => {
      clearTimeout(timer);
      clearTimeout(killer);
      signal?.removeEventListener('abort', stop);
      resolve({ code, ...text, timedOut });
    };
    child.once('error', () => end(null));
    // `close` waits for the output. A server that `adb` leaves behind may keep that open, so a
    // little after the process itself is gone it is not waited for any more.
    child.once('close', (code) => end(code));
    child.once('exit', (code) => setTimeout(() => end(code), 500).unref());
  });
  signal?.throwIfAborted();
  return output;
}

/** A device that `AndroidInstaller.find` recognised. */
export interface Target {
  kind: 'emulator' | 'phone';
  /** What `adb -s` takes. The same emulator can be listed under another one too. */
  serial: string;
  /**
   * What a lock and a record are tied to: the name of the AVD; for a phone its model and the end of
   * its serial number, because the whole number is not written down. Two phones that share it would
   * only wait for each other.
   */
  label: string;
}

export type DeviceSearch =
  | { target: Target }
  | { code: Extract<AppAcquireCode, 'cihaz_yok' | 'cihaz_desteklenmiyor'>; reason: string }
  | { code: 'telefonda_islem_gerekli'; reason: string; phoneReason: AppPhoneReason };

export interface InstallRequest {
  /** The local file. */
  path: string;
  sha256: string;
  /** Read from the file itself (`apk.ts`), never from Bitrise's answer. */
  packageName: string;
  /** The definition file's permission list. */
  allowedPackages: readonly string[];
  /** Emulators only. */
  clearData: boolean;
}

export interface InstallResult {
  code: Extract<
    AppAcquireCode,
    'kuruldu' | 'kurulum_basarisiz' | 'dogrulama_tutmadi' | 'telefonda_islem_gerekli'
  >;
  /** Null with `kuruldu`. A fixed word or the device's `INSTALL_…` code, for the log. */
  reason: string | null;
  /** Only with `telefonda_islem_gerekli`. */
  phoneReason?: AppPhoneReason;
  warnings: Array<
    Extract<AppBuildWarningCode, 'veri_korundu' | 'veri_silindi' | 'veri_temizlenmedi'>
  >;
}

const AVD_NAME = /^[A-Za-z0-9][A-Za-z0-9._ ()-]{0,99}$/;
/** e.g. `/data/app/~~Xy_z==/com.ornek.uygulama-Ab-c==/base.apk`. */
const INSTALLED_FILE = /^\/data\/app\/(?!.*\.\.)[A-Za-z0-9._~=+/-]+\.apk$/;
/** Listed like this, a device is on the network or an emulator, whatever it says itself. */
const NOT_ON_USB = /^emulator-|:|\._adb/;
/** The app on the device has another signature, or is newer: only removing it first helps. */
const NEEDS_REMOVAL = ['INSTALL_FAILED_UPDATE_INCOMPATIBLE', 'INSTALL_FAILED_VERSION_DOWNGRADE'];

const TIMED_OUT = 'sure_doldu';
const NO_SPACE = 'INSTALL_FAILED_INSUFFICIENT_STORAGE';
/** Android may refuse for want of space before it has a code to say: only an exception's text. */
const NO_SPACE_TEXT = /\bnot enough space\b/i;
/** What stopped an installation on a phone → what its owner can do about it. */
const PHONE_REASONS: ReadonlyMap<string, AppPhoneReason> = new Map([
  ['INSTALL_FAILED_VERSION_DOWNGRADE', 'surum_yeni'],
  ['INSTALL_FAILED_UPDATE_INCOMPATIBLE', 'imza_farkli'],
  ['INSTALL_FAILED_USER_RESTRICTED', 'kurulum_engellendi'],
  ['INSTALL_FAILED_VERIFICATION_FAILURE', 'kurulum_engellendi'],
  ['INSTALL_FAILED_VERIFICATION_TIMEOUT', 'kurulum_engellendi'],
  ['INSTALL_FAILED_ABORTED', 'kurulum_engellendi'],
  [NO_SPACE, 'yer_yok'],
  ['INSTALL_FAILED_OLDER_SDK', 'android_eski'],
  [TIMED_OUT, 'sure_doldu'],
]);

const phoneLabel = (model: string, serial: string): string => {
  const name = model
    .replace(/[^\p{L}\p{N} ._()+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  // A short number would be written down whole.
  const end = serial.length < 8 ? '' : ` · …${serial.slice(-4)}`;
  return `${name || 'Android telefon'}${end}`;
};

const succeeded = ({ code, stdout }: Output): boolean => code === 0 && /^Success\s*$/m.test(stdout);

/** A step that ends the installation: `kurulum_basarisiz`, or what a phone's owner has to do. */
class InstallStopped extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Kurulum durdu: ${reason}`);
    this.name = 'InstallStopped';
    this.reason = reason;
  }
}

/**
 * Finds a device and installs one APK on it. Its methods throw when `signal` is aborted. One
 * installation per device at a time is the caller's business (`service.ts`).
 */
export class AndroidInstaller {
  readonly #adb: string | null;
  readonly #installMs: number;

  /** `adb`: the executable; null when this machine has none. `installMs`: for tests. */
  constructor(adb: string | null, { installMs = INSTALL_MS }: { installMs?: number } = {}) {
    this.#adb = adb;
    this.#installMs = installMs;
  }

  get available(): boolean {
    return this.#adb !== null;
  }

  /** `device`: its serial, or an emulator's AVD name. It is only compared, never sent to `adb`. */
  async find(device: string, signal?: AbortSignal): Promise<DeviceSearch> {
    if (this.#adb === null) return { code: 'cihaz_yok', reason: 'adb_yok' };
    const listed = await this.#run(['devices'], signal);
    if (listed.code !== 0) return { code: 'cihaz_yok', reason: 'adb_yanit_vermedi' };
    const serials = connected(listed.stdout);
    if (serials.includes(device)) {
      const found = await this.#identify(device, signal);
      return typeof found === 'string'
        ? { code: 'cihaz_desteklenmiyor', reason: found }
        : { target: found };
    }
    for (const serial of serials) {
      const found = await this.#identify(serial, signal);
      if (typeof found !== 'string' && found.kind === 'emulator')
        if (plain(found.label) === plain(device)) return { target: found };
    }
    // It answers no question before its owner allows this computer, so only the list tells. Over the
    // network, or as an emulator, there would be nothing to install on afterwards either.
    if (connected(listed.stdout, 'unauthorized').includes(device) && !NOT_ON_USB.test(device))
      return {
        code: 'telefonda_islem_gerekli',
        reason: 'unauthorized',
        phoneReason: 'izin_verilmedi',
      };
    return { code: 'cihaz_yok', reason: 'bagli_degil' };
  }

  async install(
    target: Target,
    request: InstallRequest,
    signal?: AbortSignal,
  ): Promise<InstallResult> {
    const { packageName, allowedPackages, sha256 } = request;
    // Before anything else: the device's shell reads the name in every command below.
    if (!allowedPackages.includes(packageName))
      throw new Error('paket izin listesinde değil; cihaza dokunulmadı');
    const warnings: InstallResult['warnings'] = [];
    const push = async (): Promise<string | null> => {
      const output = await this.#change(
        target,
        ['install', '-r', request.path],
        signal,
        this.#installMs,
      );
      if (succeeded(output)) return null;
      if (output.timedOut) return TIMED_OUT;
      const said = `${output.stderr}\n${output.stdout}`;
      const failure = /\bINSTALL_[A-Z_]{3,60}\b/.exec(said);
      if (failure) return failure[0];
      return NO_SPACE_TEXT.test(said) ? NO_SPACE : 'bilinmeyen_hata';
    };
    try {
      // Also when nothing has to be installed: the result says what is on THIS device.
      await this.#confirm(target, signal);
      const before = await this.#installed(target, packageName, signal);
      if (before.sha256 !== sha256) {
        let failure = await push();
        if (failure !== null && NEEDS_REMOVAL.includes(failure) && target.kind === 'emulator') {
          const removed = await this.#change(target, ['uninstall', packageName], signal);
          if (!succeeded(removed)) throw new InstallStopped('kaldirilamadi');
          warnings.push('veri_silindi');
          failure = await push();
        }
        if (failure !== null) throw new InstallStopped(failure);
        // Asked again: the path changes with every installation.
        const after = await this.#installed(target, packageName, signal);
        if (after.sha256 !== sha256)
          return {
            code: 'dogrulama_tutmadi',
            reason: after.sha256 === null ? 'dosya_okunamadi' : 'ozet_farkli',
            warnings,
          };
      }
      if (request.clearData && target.kind === 'emulator') {
        const cleared = await this.#change(target, ['shell', 'pm', 'clear', packageName], signal);
        if (!succeeded(cleared)) throw new InstallStopped('veri_temizlenemedi');
      } else if (before.exists && warnings.length === 0) {
        warnings.push('veri_korundu');
        if (request.clearData) warnings.push('veri_temizlenmedi');
      }
      return { code: 'kuruldu', reason: null, warnings };
    } catch (err) {
      if (!(err instanceof InstallStopped)) throw err;
      const { reason } = err;
      const phoneReason = target.kind === 'phone' ? PHONE_REASONS.get(reason) : undefined;
      return phoneReason === undefined
        ? { code: 'kurulum_basarisiz', reason, warnings }
        : { code: 'telefonda_islem_gerekli', reason, phoneReason, warnings };
    }
  }

  #run(
    args: readonly string[],
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<Output> {
    if (this.#adb === null)
      return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false });
    return runAdb(this.#adb, args, signal, timeoutMs);
  }

  /** What the device says it is; a string: why nothing is installed on it, for the log. */
  async #identify(serial: string, signal: AbortSignal | undefined): Promise<Target | string> {
    /** Null: not answered. A property that does not exist is an empty line. */
    const property = async (name: string): Promise<string | null> => {
      const { code, stdout } = await this.#run(['-s', serial, 'shell', 'getprop', name], signal);
      return code === 0 ? stdout.trim() : null;
    };
    const [kernel, boot, avd] = await Promise.all([
      property('ro.kernel.qemu'),
      property('ro.boot.qemu'),
      property('ro.boot.qemu.avd_name'),
    ]);
    if (kernel === '1' || boot === '1')
      return avd !== null && AVD_NAME.test(avd)
        ? { kind: 'emulator', serial, label: avd }
        : 'avd_adi_yok';
    // Not "no": an emulator that did not answer must not be taken for a phone.
    if (kernel === null || boot === null || avd === null) return 'ozellik_okunamadi';
    // Before its own number is asked for: that is the phone's word only.
    if (NOT_ON_USB.test(serial)) return 'usb_degil';
    const [number, model] = await Promise.all([
      property('ro.serialno'),
      property('ro.product.model'),
    ]);
    if (number === null || number === '' || model === null) return 'ozellik_okunamadi';
    // On a cable `adb` lists a phone by its own number; over the network by an address or a name.
    if (number !== serial) return 'usb_degil';
    return { kind: 'phone', serial, label: phoneLabel(model, serial) };
  }

  /**
   * Every command that changes the device goes through here: only while the serial still answers as
   * the same device, and on a phone nothing but installing over what is there.
   */
  async #change(
    target: Target,
    args: readonly string[],
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<Output> {
    if (target.kind === 'phone' && args[0] !== 'install')
      throw new Error('telefonda uygulama kaldırılmaz, verisi silinmez; cihaza dokunulmadı');
    await this.#confirm(target, signal);
    return this.#run(['-s', target.serial, ...args], signal, timeoutMs);
  }

  /** A serial can come to mean another device: `emulator-5554` is only a port. */
  async #confirm({ kind, serial, label }: Target, signal: AbortSignal | undefined): Promise<void> {
    const found = await this.#identify(serial, signal);
    if (typeof found === 'string' || found.kind !== kind || found.label !== label)
      throw new InstallStopped('cihaz_degisti');
  }

  /** The app on the device; `sha256` is null when it is not one readable file. */
  async #installed(
    { serial }: Target,
    packageName: string,
    signal: AbortSignal | undefined,
  ): Promise<{ exists: boolean; sha256: string | null }> {
    const listed = await this.#run(['-s', serial, 'shell', 'pm', 'path', packageName], signal);
    const files = listed.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('package:'))
      .map((line) => line.slice('package:'.length));
    const [file] = files;
    if (file === undefined || files.length > 1 || !INSTALLED_FILE.test(file))
      return { exists: files.length > 0, sha256: null };
    const hashed = await this.#run(['-s', serial, 'shell', 'sha256sum', `'${file}'`], signal);
    const sha256 = hashed.code === 0 ? /^([0-9a-f]{64})\s/.exec(hashed.stdout)?.[1] : undefined;
    return { exists: true, sha256: sha256 ?? null };
  }
}
