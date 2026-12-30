/**
 * K-379: what the mobile tool may ask a person's computer to run. Everything that is not listed
 * here is refused: the list is the pinned tool's own calls (`@mobilenext/mobile-mcp`, its
 * `lib/mobilecli.js` and `lib/mobile-device.js`), minus what would reach a file, an account, the
 * clipboard or another device. A test ties the list to the version in the `Dockerfile`: a new
 * version is read again by a person before the list moves.
 *
 * Checked here in full, at Studio's door (the agent could call the proxy by hand); the bridge
 * checks the sub-command, the device and the forbidden flags a second time.
 */
export const MOBILE_MCP_VERSION = '1.0.23';
export const MOBILECLI_VERSION = '1.0.32';

/** The mobile tools a bridged run is offered; every other tool of that server is refused. */
export const BRIDGE_MOBILE_TOOLS: readonly string[] = [
  'mobile_list_available_devices',
  'mobile_list_apps',
  'mobile_get_foreground_app',
  'mobile_launch_app',
  'mobile_terminate_app',
  'mobile_get_screen_size',
  'mobile_click_on_screen_at_coordinates',
  'mobile_double_tap_on_screen',
  'mobile_drag_on_screen',
  'mobile_long_press_on_screen_at_coordinates',
  'mobile_list_elements_on_screen',
  'mobile_press_button',
  'mobile_open_url',
  'mobile_swipe_on_screen',
  'mobile_type_keys',
  'mobile_fill_text',
  'mobile_take_screenshot',
  'mobile_set_orientation',
  'mobile_fold_device',
  'mobile_set_location',
  'mobile_get_device_logs',
  'mobile_get_orientation',
  'mobile_list_crashes',
  'mobile_get_crash',
];

/**
 * Düzeltme 8: the other tools of the pinned mobile server. A bridged run is not shown them: the
 * door would refuse each (`BRIDGE_MOBILE_TOOLS` is the list that counts), and the server's own
 * guidance recommends `mobile_batch_commands`, whose steps would not pass the filter either.
 * Kept complete by a test against the pinned version.
 */
export const BRIDGE_HIDDEN_MOBILE_TOOLS: readonly string[] = [
  'mobile_batch_commands',
  'mobile_install_app',
  'mobile_uninstall_app',
  'mobile_clear_app_data',
  'mobile_clipboard',
  'mobile_save_screenshot',
  'mobile_start_screen_recording',
  'mobile_stop_screen_recording',
  'mobile_allocate_remote_device',
  'mobile_release_remote_device',
  'mobile_list_remote_devices',
  'mobile_login_to_cloud_provider',
];

export type CliRefusal =
  'empty' | 'too_long' | 'not_listed' | 'bad_argument' | 'device' | 'url_scheme' | 'url_origin';

export interface CliVerdict {
  ok: true;
  /** A short, secret-free name of the operation (logs, the activity line). */
  operation: string;
  timeoutMs: number;
  /** `devices`: the answer is narrowed to the run's device before the tool sees it. */
  devices: boolean;
  /** Index of the free text (`io text` / `io fill`), never logged; -1 = none. */
  textAt: number;
}

export type CliCheck = CliVerdict | { ok: false; reason: CliRefusal };

const ARGS_MAX = 40;
const ARG_BYTES_MAX = 8192;
const code = (n: number): string => String.fromCharCode(n);
/** NUL … US. */
const CONTROL = new RegExp('[' + code(0) + '-' + code(31) + ']');
const INT = /^\d{1,6}$/;
const POINT = /^-?\d{1,5},-?\d{1,5}$/;
const REF = /^@?[A-Za-z0-9][A-Za-z0-9._:@#/=+-]{0,199}$/;
const FOUR = /^-?\d{1,5},-?\d{1,5},-?\d{1,5},-?\d{1,5}$/;
const PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const LOCATION = /^-?\d{1,3}(\.\d{1,10})?,-?\d{1,3}(\.\d{1,10})?$/;
const SCALE = /^(0(\.\d{1,4})?|1(\.0{1,4})?)$/;
const CRASH_ID = /^[A-Za-z0-9][A-Za-z0-9._:@ -]{0,299}$/;
const FORBIDDEN_URL = /^(file|content|intent|javascript|data|vbscript|blob|about):/i;

const refuse = (reason: CliRefusal): CliCheck => ({ ok: false, reason });
const pointOrRef = (value: string): boolean => POINT.test(value) || REF.test(value);
/** A drag is `<from>,<to>`, each a point (`x,y`) or an element reference. */
const dragSpec = (value: string): boolean => {
  const parts = value.split(',');
  return (
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every((part) => /^-?\d{1,5}$/.test(part) || REF.test(part))
  );
};
const filterText = (value: string): boolean =>
  value.length >= 1 && value.length <= 200 && !CONTROL.test(value);

/**
 * Removes `--device <id>` (exactly once, the run's own device) and returns what is left; null
 * when it is missing, repeated or names another device.
 */
function withoutDevice(args: readonly string[], deviceId: string): string[] | null {
  const rest: string[] = [];
  let seen = 0;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--device') {
      if (args[i + 1] !== deviceId) return null;
      seen += 1;
      i += 1;
    } else if (arg.startsWith('--device=')) return null;
    else rest.push(arg);
  }
  return seen === 1 ? rest : null;
}

const same = (rest: readonly string[], ...want: string[]): boolean =>
  rest.length === want.length && want.every((word, i) => rest[i] === word);

/** Flags with one value each, any order, each at most once (unless in `repeat`). */
function flags(
  rest: readonly string[],
  allowed: Record<string, (value: string) => boolean>,
  repeat: readonly string[] = [],
): boolean {
  const used = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    const rule = allowed[flag];
    if (rule === undefined || value === undefined || !rule(value)) return false;
    if (used.has(flag) && !repeat.includes(flag)) return false;
    used.add(flag);
  }
  return true;
}
const matches =
  (pattern: RegExp) =>
  (value: string): boolean =>
    pattern.test(value);

export interface CliContext {
  /** The device the bridge chose for this run. */
  deviceId: string;
  /** Origins the run's environment allows (`url` with http/https); empty = none. */
  allowedOrigins: readonly string[];
}

const ok = (
  operation: string,
  timeoutMs = 60_000,
  extra: Partial<Pick<CliVerdict, 'devices' | 'textAt'>> = {},
): CliVerdict => ({ ok: true, operation, timeoutMs, devices: false, textAt: -1, ...extra });

export function checkCli(args: readonly string[], context: CliContext): CliCheck {
  if (args.length === 0) return refuse('empty');
  if (args.length > ARGS_MAX || args.some((arg) => Buffer.byteLength(arg) > ARG_BYTES_MAX))
    return refuse('too_long');
  if (args.some((arg) => arg.includes(code(0)))) return refuse('bad_argument');

  if (same(args, '--version')) return ok('version', 15_000);
  if (args[0] === 'devices') {
    const tail = args.slice(1);
    return tail.filter((arg) => arg === '--include-offline').length <= 1 &&
      flags(
        tail.filter((arg) => arg !== '--include-offline'),
        {
          '--platform': matches(/^(ios|android)$/),
          '--type': matches(/^(real|emulator|simulator)$/),
        },
      )
      ? ok('devices', 30_000, { devices: true })
      : refuse('bad_argument');
  }

  // Free text goes after `--`, as the one last argument; nothing before it is the text.
  const dash = args.indexOf('--');
  const head = dash === -1 ? args : args.slice(0, dash);
  const rest = withoutDevice(head, context.deviceId);
  if (rest === null) return refuse('device');
  const [a, b, c] = rest;

  if (dash !== -1) {
    if (args.length !== dash + 2) return refuse('bad_argument');
    if (same(rest, 'io', 'text')) return ok('type', 60_000, { textAt: dash + 1 });
    if (same(rest, 'io', 'fill')) return ok('fill', 60_000, { textAt: dash + 1 });
    return refuse('not_listed');
  }

  if (a === 'device') {
    if (same(rest, 'device', 'info')) return ok('device info');
    if (same(rest, 'device', 'orientation', 'get')) return ok('orientation');
    if (rest.length === 4 && b === 'orientation' && c === 'set')
      return /^(portrait|landscape)$/.test(rest[3]!) ? ok('orientation') : refuse('bad_argument');
    if (rest.length === 3 && b === 'fold')
      return NAME.test(c!) ? ok('fold') : refuse('bad_argument');
    if (same(rest, 'device', 'location', 'clear')) return ok('location');
    if (rest.length === 4 && b === 'location' && c === 'set')
      return LOCATION.test(rest[3]!) ? ok('location') : refuse('bad_argument');
    if (b === 'logs') {
      const tail = rest.slice(2);
      const limit = tail.indexOf('--limit');
      const count = limit === -1 ? Number.NaN : Number(tail[limit + 1]);
      return flags(tail, { '--limit': matches(INT), '--filter': filterText }, ['--filter']) &&
        Number.isInteger(count) &&
        count >= 1 &&
        count <= 1000
        ? ok('logs')
        : refuse('bad_argument');
    }
    if (same(rest, 'device', 'crashes', 'list')) return ok('crashes');
    if (rest.length === 4 && b === 'crashes' && c === 'get')
      return CRASH_ID.test(rest[3]!) ? ok('crashes') : refuse('bad_argument');
    return refuse('not_listed');
  }

  if (a === 'apps') {
    if (same(rest, 'apps', 'list')) return ok('apps');
    if (same(rest, 'apps', 'foreground')) return ok('apps');
    if (rest.length === 3 && (b === 'launch' || b === 'terminate'))
      return PACKAGE.test(c!) ? ok('app ' + b) : refuse('bad_argument');
    return refuse('not_listed');
  }

  if (a === 'io') {
    if ((b === 'tap' || b === 'doubletap') && rest.length === 3)
      return pointOrRef(c!) ? ok(b) : refuse('bad_argument');
    if (b === 'longpress' && rest.length === 5)
      return pointOrRef(c!) && flags(rest.slice(3), { '--duration': matches(INT) })
        ? ok('longpress')
        : refuse('bad_argument');
    if (b === 'swipe' && rest.length === 3)
      return FOUR.test(c!) ? ok('swipe') : refuse('bad_argument');
    if (b === 'drag' && (rest.length === 3 || rest.length === 5))
      return dragSpec(c!) && flags(rest.slice(3), { '--hold': matches(INT) })
        ? ok('drag')
        : refuse('bad_argument');
    if (b === 'button' && rest.length === 3)
      return NAME.test(c!) ? ok('button') : refuse('bad_argument');
    return refuse('not_listed');
  }

  if (a === 'dump') {
    if (same(rest, 'dump', 'ui')) return ok('read screen');
    if (same(rest, 'dump', 'ui', '--format', 'raw', '--full')) return ok('read screen');
    return refuse('not_listed');
  }

  if (a === 'screenshot') {
    const tail = rest.slice(1);
    return flags(tail, {
      '--format': matches(/^(png|jpeg)$/),
      '--output': matches(/^-$/),
      '--quality': matches(/^(100|[1-9]?\d)$/),
      '--clip': matches(FOUR),
      '--max-size': matches(/^\d{2,5}$/),
      '--scale': matches(SCALE),
    }) &&
      tail.includes('--output') &&
      tail.includes('--format')
      ? ok('screenshot', 25_000)
      : refuse('bad_argument');
  }

  if (a === 'url' && rest.length === 2) {
    const address = b!;
    if (address.startsWith('-') || CONTROL.test(address) || address.includes(' '))
      return refuse('bad_argument');
    if (FORBIDDEN_URL.test(address)) return refuse('url_scheme');
    if (/^https?:/i.test(address)) {
      let origin: string;
      try {
        origin = new URL(address).origin;
      } catch {
        return refuse('bad_argument');
      }
      return context.allowedOrigins.includes(origin) ? ok('open url') : refuse('url_origin');
    }
    // An app's own scheme (a deep link).
    return /^[a-z][a-z0-9+.-]{1,40}:/i.test(address) ? ok('open url') : refuse('bad_argument');
  }

  if (same(rest, 'agent', 'status')) return ok('agent status');
  if (same(rest, 'agent', 'install')) return ok('agent install', 180_000);
  return refuse('not_listed');
}

/**
 * `mobilecli devices` as the tool reads it, narrowed to the run's own device, so the agent is
 * never shown (and cannot switch to) another one. Output that is not the expected JSON is
 * replaced by an empty list rather than passed on.
 */
export function narrowDevices(stdout: Buffer, deviceId: string): Buffer {
  try {
    const parsed = JSON.parse(stdout.toString('utf8')) as { data?: { devices?: unknown } };
    const devices: unknown[] = Array.isArray(parsed.data?.devices) ? parsed.data.devices : [];
    const mine = devices.filter(
      (device) =>
        typeof device === 'object' &&
        device !== null &&
        ((device as { id?: unknown }).id === deviceId ||
          (device as { name?: unknown }).name === deviceId),
    );
    return Buffer.from(JSON.stringify({ ...parsed, data: { ...parsed.data, devices: mine } }));
  } catch {
    return Buffer.from(JSON.stringify({ status: 'ok', data: { devices: [] } }));
  }
}
