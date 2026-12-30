/**
 * K-379: the device bridge's hub. A person's computer keeps a small bridge connected to Studio
 * (outbound long polling); a mobile run of THAT person sends the mobile tool's commands through
 * it. Everything is in memory: a restart drops the sessions and the bridges sign in again.
 *
 *  - A computer (`computerId`) belongs to the person whose key opened it; a run reaches only its
 *    owner's computers, one run per computer at a time.
 *  - Two lanes per computer, one job in flight on each: `action` (everything) and `frame` (the
 *    live view's screenshots), so a frame never delays a tap.
 *  - A run talks through a token of its own (the proxy in the image presents it); the token maps
 *    to the run's computer and device here, so nothing the agent can read names another person.
 *
 * Nothing here logs a key, a token or typed text.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  DEVICE_BRIDGE_ALIVE_MS,
  DEVICE_BRIDGE_COMPUTERS_MAX,
  DEVICE_BRIDGE_POLL_SECONDS,
  DeviceBridgePrepareResult,
  deviceBridgeNoticeOf,
  deviceBridgeText,
} from '@studio/contracts';
import type {
  DeviceBridgeComputer,
  DeviceBridgeDevice,
  DeviceBridgeNoticeCode,
  DeviceBridgePlatform,
  DeviceBridgePlatformState,
  DeviceBridgeSessionRequest,
  DeviceBridgeState,
  DeviceBridgeView,
} from '@studio/contracts';
import { checkCli, narrowDevices } from './allowlist.ts';

export type Lane = 'action' | 'frame';
export type CloseReason = 'key_revoked' | 'stopped' | 'shutdown';
export type RunPlatform = DeviceBridgePlatform | 'any';
/** The kind of device a request names: a real one, a virtual one, or (empty) either. */
export type RunDeviceKind = 'real' | 'virtual' | '';

/** The oldest bridge this Studio still talks to (`mac/<n>`, `windows/<n>`). */
export const MIN_BRIDGE_VERSION = 2;
export const SESSION_PREFIX = 'dbs_';
export const RUN_TOKEN_PREFIX = 'dbr_';
/** The commands whose output is text of the device's screen or logs (`dump ui`, `device logs`, `device crashes`). */
const textOutput = (args: readonly string[]): boolean =>
  args[0] === 'dump' || (args[0] === 'device' && (args[1] === 'logs' || args[1] === 'crashes'));

const mapStrings = (value: unknown, fn: (text: string) => string): unknown =>
  typeof value === 'string'
    ? fn(value)
    : Array.isArray(value)
      ? value.map((item) => mapStrings(item, fn))
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, item]) => [
              fn(key),
              mapStrings(item, fn),
            ]),
          )
        : value;

/**
 * A text output with the run's vault values masked. JSON is masked string by string (a value
 * with a quote or a backslash is escaped in the raw text and would not be found there); what is
 * not JSON is masked as it is.
 */
export function maskOutput(body: Buffer, mask: (text: string) => string): Buffer {
  const raw = body.toString('utf8');
  try {
    return Buffer.from(JSON.stringify(mapStrings(JSON.parse(raw), mask)), 'utf8');
  } catch {
    return Buffer.from(mask(raw), 'utf8');
  }
}
/** The bridge's own exit codes (the contract). */
export const EXIT_REFUSED = 126;
export const EXIT_TIMEOUT = 124;
export const EXIT_BRIDGE = 125;
const RESULT_BYTES_MAX = 8 * 1024 * 1024;
const FRAME_ARGS = ['--format', 'jpeg', '--output', '-', '--quality', '60', '--max-size', '960'];

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const b64 = (text: string): string => 'b' + Buffer.from(text, 'utf8').toString('base64');

export interface JobResult {
  exit: number;
  stderr: string;
  body: Buffer;
}

interface Job {
  id: string;
  kind: 'cli' | 'prepare' | 'release' | 'close';
  args: string[];
  lane: Lane;
  /** Null: no result is expected (`close`). */
  settle: ((result: JobResult) => void) | null;
  timer: NodeJS.Timeout | null;
}

interface LaneState {
  queue: Job[];
  /** The open poll, if any. */
  waiter: ((job: Job | null) => void) | null;
  inFlight: Job | null;
}

interface Computer {
  userId: string;
  userName: string;
  computerId: string;
  name: string;
  os: DeviceBridgeSessionRequest['os'];
  /** sha256 of the session token; null once the session ended. */
  session: string | null;
  keySha: string;
  connectedAt: number;
  lastSeen: number;
  lastRunAt: number;
  state: DeviceBridgeState | null;
  lanes: Record<Lane, LaneState>;
  /** The run that holds this computer. */
  runId: string | null;
  /** Set when the session is being ended: delivered once on the action lane, then 401. */
  closing: CloseReason | null;
}

interface Binding {
  runId: string;
  userId: string;
  computer: Computer;
  platform: RunPlatform;
  kind: RunDeviceKind;
  allowedOrigins: () => readonly string[];
  mask: (text: string) => string;
  device: DeviceBridgeDevice | null;
  /** Why the run cannot use a device (the sentence shown to the person); null while it can. */
  blocked: { code: DeviceBridgeNoticeCode; message: string } | null;
  prepared: Promise<void> | null;
  /** The switch to another platform in progress (`use`), if any. */
  switching: Promise<void> | null;
  iphoneNote: boolean;
}

/** A run that cannot start: the code and the one sentence shown on the web and by Claude. */
export class DeviceBridgeBlocked extends Error {
  override name = 'DeviceBridgeBlocked';
  readonly code: DeviceBridgeNoticeCode;
  constructor(code: DeviceBridgeNoticeCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type OpenResult =
  | { ok: true; session: string; user: string; pollSeconds: number }
  | { ok: false; reason: 'outdated' | 'protocol' | 'too_many' };

export interface HubOptions {
  /** Is the key (its digest) that opened a session still on file? */
  keyAlive: (keySha: string) => boolean;
  now?: () => number;
  pollMs?: number;
  /** Tests: shorter waits (ms) by job kind. */
  timeouts?: Partial<Record<'cli' | 'screenshot' | 'install' | 'prepare' | 'release', number>>;
  onEvent?: (event: {
    type: 'connected' | 'closed' | 'prepared' | 'released' | 'refused';
    userId: string;
    computerId: string;
    detail?: string;
  }) => void;
}

const emptyLane = (): LaneState => ({ queue: [], waiter: null, inFlight: null });

export class DeviceBridgeHub {
  readonly #options: HubOptions;
  readonly #now: () => number;
  readonly #pollMs: number;
  /** Key: `<userId>\n<computerId>`. */
  readonly #computers = new Map<string, Computer>();
  /** sha256(session token) → computer. */
  readonly #sessions = new Map<string, Computer>();
  /** sha256(run token) → binding. */
  readonly #tokens = new Map<string, Binding>();
  readonly #runs = new Map<string, Binding>();
  #jobs = 0;
  #closed = false;

  constructor(options: HubOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#pollMs = options.pollMs ?? DEVICE_BRIDGE_POLL_SECONDS * 1000;
  }

  /* ------------------------------ the bridge's side ------------------------------ */

  #connected(computer: Computer): boolean {
    if (computer.session === null || computer.closing !== null) return false;
    return (
      computer.lanes.action.waiter !== null ||
      computer.lanes.frame.waiter !== null ||
      // The bridge asks no lane while it prepares a device (an emulator may take minutes to
      // start): with that job at the bridge the computer is connected. The job's own time limit
      // ends it, and then the rule is the old one.
      computer.lanes.action.inFlight?.kind === 'prepare' ||
      this.#now() - computer.lastSeen < DEVICE_BRIDGE_ALIVE_MS
    );
  }

  #of(userId: string): Computer[] {
    return [...this.#computers.values()].filter((computer) => computer.userId === userId);
  }

  open(
    person: { userId: string; name: string },
    keySha: string,
    request: DeviceBridgeSessionRequest,
  ): OpenResult {
    if (request.protocol !== 1) return { ok: false, reason: 'protocol' };
    const version = Number(/^[a-z]+\/(\d{1,6})$/.exec(request.bridge)?.[1] ?? Number.NaN);
    if (!Number.isInteger(version) || version < MIN_BRIDGE_VERSION)
      return { ok: false, reason: 'outdated' };
    const key = person.userId + '\n' + request.computerId;
    let computer = this.#computers.get(key);
    if (computer === undefined) {
      const mine = this.#of(person.userId);
      if (mine.length >= DEVICE_BRIDGE_COMPUTERS_MAX) {
        // A computer that is gone and holds no run makes room; otherwise the sixth is refused.
        const gone = mine
          .filter((other) => !this.#connected(other) && other.runId === null)
          .sort((x, y) => x.lastSeen - y.lastSeen)[0];
        if (gone === undefined) return { ok: false, reason: 'too_many' };
        this.#forget(gone);
      }
      computer = {
        userId: person.userId,
        userName: person.name,
        computerId: request.computerId,
        name: request.computer,
        os: request.os,
        session: null,
        keySha,
        connectedAt: this.#now(),
        lastSeen: this.#now(),
        lastRunAt: 0,
        state: null,
        lanes: { action: emptyLane(), frame: emptyLane() },
        runId: null,
        closing: null,
      };
      this.#computers.set(key, computer);
    } else {
      // The same computer again: its new session takes the old one's place; what is queued (and
      // the run it holds) goes on with the new session.
      if (computer.session !== null) this.#sessions.delete(computer.session);
      for (const lane of Object.values(computer.lanes)) {
        lane.waiter?.(null);
        lane.waiter = null;
        lane.queue = lane.queue.filter((job) => job.kind !== 'close');
      }
      computer.name = request.computer;
      computer.os = request.os;
      computer.userName = person.name;
      computer.keySha = keySha;
      computer.connectedAt = this.#now();
      computer.lastSeen = this.#now();
      computer.closing = null;
    }
    const token = SESSION_PREFIX + randomBytes(32).toString('base64url');
    computer.session = sha(token);
    this.#sessions.set(computer.session, computer);
    this.#options.onEvent?.({
      type: 'connected',
      userId: computer.userId,
      computerId: computer.computerId,
    });
    return {
      ok: true,
      session: token,
      user: person.name,
      pollSeconds: Math.round(this.#pollMs / 1000),
    };
  }

  /** The computer behind a session token; null when the session is over or its key is gone. */
  bySession(token: string | null): BridgeSession | null {
    if (token === null || !token.startsWith(SESSION_PREFIX)) return null;
    const computer = this.#sessions.get(sha(token));
    if (computer === undefined) return null;
    if (computer.closing === null && !this.#options.keyAlive(computer.keySha))
      this.#end(computer, 'key_revoked');
    computer.lastSeen = this.#now();
    return { computer };
  }

  /** The next job's line for the bridge, or null (204) when nothing came in time. */
  next(session: BridgeSession, lane: Lane, signal: AbortSignal): Promise<string | null> {
    const computer = session.computer as Computer;
    const state = computer.lanes[lane];
    // A second poll on a lane replaces the first (a retry after a lost answer).
    state.waiter?.(null);
    state.waiter = null;
    return new Promise((resolve) => {
      let done = false;
      const finish = (job: Job | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (state.waiter === finish) state.waiter = null;
        if (job === null) return resolve(null);
        if (job.kind === 'close') this.#drop(computer);
        else state.inFlight = job;
        resolve([job.id, job.kind, ...job.args.map(b64)].join(' '));
      };
      const onAbort = (): void => finish(null);
      const timer = setTimeout(() => finish(null), this.#pollMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      state.waiter = finish;
      this.#pump(computer, lane);
    });
  }

  #pump(computer: Computer, lane: Lane): void {
    const state = computer.lanes[lane];
    // `close` does not wait for the job in flight.
    if (state.waiter === null || (state.inFlight !== null && state.queue[0]?.kind !== 'close'))
      return;
    const job = state.queue.shift();
    if (job !== undefined) state.waiter(job);
  }

  /** False: the job is unknown or its time has passed (404; the bridge ignores it). */
  result(session: BridgeSession, id: string, result: JobResult): boolean {
    const computer = session.computer as Computer;
    for (const lane of ['action', 'frame'] as const) {
      const state = computer.lanes[lane];
      if (state.inFlight?.id !== id) continue;
      const job = state.inFlight;
      state.inFlight = null;
      if (job.timer !== null) clearTimeout(job.timer);
      job.settle?.({
        exit: result.exit,
        stderr: result.stderr.slice(0, 600),
        body: result.body.subarray(0, RESULT_BYTES_MAX),
      });
      this.#pump(computer, lane);
      return true;
    }
    return false;
  }

  setState(session: BridgeSession, state: DeviceBridgeState): void {
    (session.computer as Computer).state = state;
  }

  /** `DELETE /sessions/current`: the bridge is going away by itself. */
  leave(session: BridgeSession): void {
    this.#drop(session.computer as Computer);
  }

  /** Ends a session: the reason is delivered once on the action lane, then the token is dead. */
  #end(computer: Computer, reason: CloseReason): void {
    if (computer.session === null || computer.closing !== null) return;
    computer.closing = reason;
    const state = computer.lanes.action;
    const job: Job = {
      id: this.#id(),
      kind: 'close',
      args: [reason],
      lane: 'action',
      settle: null,
      timer: null,
    };
    state.queue.unshift(job);
    // `close` does not wait for the job in flight.
    if (state.waiter !== null) {
      state.queue.shift();
      state.waiter(job);
    }
    this.#options.onEvent?.({
      type: 'closed',
      userId: computer.userId,
      computerId: computer.computerId,
      detail: reason,
    });
  }

  /** The session is over: its token is forgotten, what waited for it fails now. */
  #drop(computer: Computer): void {
    if (computer.session !== null) this.#sessions.delete(computer.session);
    computer.session = null;
    for (const state of Object.values(computer.lanes)) {
      const waiting = [...state.queue, ...(state.inFlight !== null ? [state.inFlight] : [])];
      state.queue = [];
      state.inFlight = null;
      const waiter = state.waiter;
      state.waiter = null;
      waiter?.(null);
      for (const job of waiting) {
        if (job.timer !== null) clearTimeout(job.timer);
        job.settle?.({ exit: EXIT_BRIDGE, stderr: this.#gone(computer), body: Buffer.alloc(0) });
      }
    }
  }

  #forget(computer: Computer): void {
    this.#drop(computer);
    this.#computers.delete(computer.userId + '\n' + computer.computerId);
  }

  #gone(computer: Computer): string {
    return deviceBridgeText('disconnected', { computer: computer.name });
  }

  #id(): string {
    this.#jobs += 1;
    return 'j' + String(this.#jobs) + '_' + randomBytes(6).toString('base64url');
  }

  #send(
    computer: Computer,
    kind: Job['kind'],
    args: string[],
    lane: Lane,
    timeoutMs: number,
  ): Promise<JobResult> {
    if (computer.session === null || computer.closing !== null)
      return Promise.resolve({
        exit: EXIT_BRIDGE,
        stderr: this.#gone(computer),
        body: Buffer.alloc(0),
      });
    return new Promise((resolve) => {
      const job: Job = { id: this.#id(), kind, args, lane, settle: resolve, timer: null };
      const state = computer.lanes[lane];
      job.timer = setTimeout(() => {
        job.settle = null;
        state.queue = state.queue.filter((other) => other !== job);
        if (state.inFlight === job) {
          state.inFlight = null;
          this.#pump(computer, lane);
        }
        resolve({
          exit: EXIT_TIMEOUT,
          stderr: this.#connected(computer)
            ? 'Bilgisayar zamanında yanıt vermedi.'
            : this.#gone(computer),
          body: Buffer.alloc(0),
        });
      }, timeoutMs);
      job.timer.unref?.();
      state.queue.push(job);
      this.#pump(computer, lane);
    });
  }

  #wait(kind: 'cli' | 'screenshot' | 'install' | 'prepare' | 'release', fallback: number): number {
    return this.#options.timeouts?.[kind] ?? fallback;
  }

  /* ------------------------------ Studio's side ------------------------------ */

  #view(computer: Computer): DeviceBridgeComputer {
    // What a computer said before it went away is not shown as if it were still so.
    const state = this.#connected(computer) ? computer.state : null;
    return {
      computerId: computer.computerId,
      computer: computer.name,
      os: computer.os,
      connected: this.#connected(computer),
      busy: computer.runId !== null,
      android: state?.android ?? null,
      ios: state?.ios ?? null,
      starting: state?.starting ?? null,
      iphonePlugged: state?.iphonePlugged === true,
      devices: state?.devices ?? [],
      connectedAt: new Date(computer.connectedAt).toISOString(),
    };
  }

  /** The person's own computers and the one sentence that says where they stand. */
  view(userId: string, platform: RunPlatform = 'any'): Omit<DeviceBridgeView, 'installMac'> {
    const computers = this.#of(userId).sort((x, y) => y.connectedAt - x.connectedAt);
    const picked = this.#pick(userId, platform);
    return {
      available: true,
      code: picked.ok ? 'ready' : picked.code,
      message: picked.ok ? deviceBridgeText('ready') : picked.message,
      computers: computers.map((computer) => this.#view(computer)),
    };
  }

  /** The computers of everybody, for an administrator's overview: names only, no devices. */
  connectedCount(): number {
    return [...this.#computers.values()].filter((computer) => this.#connected(computer)).length;
  }

  /** The person pressed "Bağlantıyı kes": that computer's bridge stops. False: not theirs. */
  disconnect(userId: string, computerId: string): boolean {
    const computer = this.#computers.get(userId + '\n' + computerId);
    if (computer === undefined) return false;
    if (computer.session === null) this.#computers.delete(userId + '\n' + computerId);
    else this.#end(computer, 'stopped');
    return true;
  }

  /** The person's key was removed or replaced: every session it opened ends now. */
  keyChanged(userId: string): void {
    for (const computer of this.#of(userId))
      if (!this.#options.keyAlive(computer.keySha)) this.#end(computer, 'key_revoked');
  }

  #score(computer: Computer, platform: RunPlatform): number {
    const of = (state: DeviceBridgePlatformState | undefined): number =>
      state === 'ready' ? 2 : state === 'startable' ? 1 : 0;
    if (computer.state === null) return 1;
    if (platform === 'any') return Math.max(of(computer.state.android), of(computer.state.ios));
    return of(computer.state[platform]);
  }

  #pick(
    userId: string,
    platform: RunPlatform,
  ):
    | { ok: true; computer: Computer }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string } {
    const mine = this.#of(userId);
    const blocked = (
      code: DeviceBridgeNoticeCode,
      names: { device?: string | null; computer?: string | null } = {},
    ) => ({ ok: false as const, code, message: deviceBridgeText(code, names) });
    if (mine.length === 0) return blocked('not_connected');
    const connected = mine.filter((computer) => this.#connected(computer));
    if (connected.length === 0) {
      const last = [...mine].sort((x, y) => y.lastSeen - x.lastSeen)[0]!;
      return blocked('disconnected', { computer: last.name });
    }
    const free = connected.filter((computer) => computer.runId === null);
    if (free.length === 0) return blocked('device_busy');
    const best = [...free].sort(
      (x, y) =>
        this.#score(y, platform) - this.#score(x, platform) ||
        y.lastRunAt - x.lastRunAt ||
        y.connectedAt - x.connectedAt,
    )[0]!;
    if (this.#score(best, platform) === 0 && best.state !== null) {
      const state =
        platform === 'ios'
          ? best.state.ios
          : platform === 'android'
            ? best.state.android
            : best.state.android;
      return blocked(deviceBridgeNoticeOf(state), { device: best.state.starting ?? null });
    }
    return { ok: true, computer: best };
  }

  /**
   * Gives a run one of its owner's computers (chosen once, for the whole run) and a token of
   * its own. Throws `DeviceBridgeBlocked` when no computer of that person can take it now.
   */
  bind(input: {
    runId: string;
    userId: string;
    platform: RunPlatform;
    /** `virtual`: the bridge never touches a plugged phone; `real`: never starts an emulator. */
    kind?: RunDeviceKind;
    /** Read at every call: the run's environment is known only once it opened its test run. */
    allowedOrigins: () => readonly string[];
    /** Masks the run's vault values in a text (value → reference); default: nothing to mask. */
    mask?: (text: string) => string;
  }): { token: string; computer: string } {
    const picked = this.#pick(input.userId, input.platform);
    if (!picked.ok) throw new DeviceBridgeBlocked(picked.code, picked.message);
    const token = RUN_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const binding: Binding = {
      runId: input.runId,
      userId: input.userId,
      computer: picked.computer,
      platform: input.platform,
      kind: input.kind ?? '',
      allowedOrigins: input.allowedOrigins,
      mask: input.mask ?? ((text) => text),
      device: null,
      blocked: null,
      prepared: null,
      switching: null,
      iphoneNote: false,
    };
    picked.computer.runId = input.runId;
    this.#tokens.set(sha(token), binding);
    this.#runs.set(input.runId, binding);
    return { token, computer: picked.computer.name };
  }

  /** Has this person a computer a mobile run could use right now? (No side effect.) */
  usable(userId: string, platform: RunPlatform = 'any'): boolean {
    return this.#pick(userId, platform).ok;
  }

  /** Does this person have any computer on record (connected or not)? */
  known(userId: string): boolean {
    return this.#of(userId).length > 0;
  }

  /**
   * One `prepare` at the bridge: the device it chose (and, when needed, started), or the notice
   * for the person. Args: platform, kind, device id.
   */
  async #prepareOnce(
    binding: Binding,
    args: [RunPlatform, RunDeviceKind, string],
  ): Promise<
    | { ok: true; device: DeviceBridgeDevice; iphoneNote: boolean }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string }
  > {
    const result = await this.#send(
      binding.computer,
      'prepare',
      args,
      'action',
      this.#wait('prepare', 240_000),
    );
    const block = (code: DeviceBridgeNoticeCode, device?: string | null) => ({
      ok: false as const,
      code,
      message: deviceBridgeText(code, { device, computer: binding.computer.name }),
    });
    if (result.exit !== 0)
      return result.exit === EXIT_BRIDGE || !this.#connected(binding.computer)
        ? block('disconnected')
        : block('start_failed');
    let parsed: DeviceBridgePrepareResult;
    try {
      parsed = DeviceBridgePrepareResult.parse(JSON.parse(result.body.toString('utf8')));
    } catch {
      return block('start_failed');
    }
    if (parsed.status !== 'ready' || parsed.device === null)
      return block(
        parsed.status === 'ready' ? 'start_failed' : deviceBridgeNoticeOf(parsed.status),
        parsed.failed ?? binding.computer.state?.starting ?? null,
      );
    this.#options.onEvent?.({
      type: 'prepared',
      userId: binding.userId,
      computerId: binding.computer.computerId,
      detail: parsed.device.platform + ' ' + parsed.device.kind,
    });
    return {
      ok: true,
      device: parsed.device,
      iphoneNote: parsed.iphonePlugged === true && parsed.device.kind === 'simulator',
    };
  }

  /** The bridge chooses (and, when needed, starts) the run's device. Once per run. */
  prepare(runId: string): Promise<void> {
    const binding = this.#runs.get(runId);
    if (binding === undefined) return Promise.resolve();
    binding.prepared ??= (async () => {
      // Platform, kind, device id (no way to choose one yet: always empty).
      const got = await this.#prepareOnce(binding, [binding.platform, binding.kind, '']);
      if (!got.ok) {
        binding.blocked = { code: got.code, message: got.message };
        return;
      }
      binding.device = got.device;
      binding.iphoneNote = got.iphoneNote;
    })();
    return binding.prepared;
  }

  /**
   * Düzeltme 6: the run moves to a device of the other platform on the same computer (a job
   * that asks for both). When there is none, the run goes back to the device it had and keeps
   * working with it; the answer carries the sentence for the person.
   */
  async use(
    runId: string,
    platform: DeviceBridgePlatform,
  ): Promise<
    | { ok: true; device: DeviceBridgeDevice }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string }
  > {
    const binding = this.#runs.get(runId);
    if (binding === undefined)
      return { ok: false, code: 'not_connected', message: deviceBridgeText('not_connected') };
    await this.prepare(runId);
    if (binding.blocked !== null) return { ok: false, ...binding.blocked };
    const previous = binding.device;
    if (previous !== null && previous.platform === platform) return { ok: true, device: previous };
    // One switch at a time: the device a command is checked against never changes under it.
    const switching = (binding.switching ?? Promise.resolve()).then(async () => {
      const got = await this.#prepareOnce(binding, [platform, binding.kind, '']);
      if (got.ok) {
        binding.device = got.device;
        binding.iphoneNote = got.iphoneNote;
        return { ok: true as const, device: got.device };
      }
      if (previous !== null) {
        const back = await this.#prepareOnce(binding, [previous.platform, '', previous.id]);
        if (back.ok) binding.device = back.device;
        else
          binding.blocked = {
            code: back.code === 'disconnected' ? 'disconnected' : 'device_gone',
            message: back.code === 'disconnected' ? back.message : deviceBridgeText('device_gone'),
          };
      }
      return { ok: false as const, code: got.code, message: got.message };
    });
    binding.switching = switching.then(
      () => undefined,
      () => undefined,
    );
    return switching;
  }

  /** What a run was given (after `prepare`): its computer and device, or why it has none. */
  runInfo(runId: string): {
    computer: string;
    device: DeviceBridgeDevice | null;
    blocked: { code: DeviceBridgeNoticeCode; message: string } | null;
    iphoneNote: boolean;
  } | null {
    const binding = this.#runs.get(runId);
    return binding === undefined
      ? null
      : {
          computer: binding.computer.name,
          device: binding.device,
          blocked: binding.blocked,
          iphoneNote: binding.iphoneNote,
        };
  }

  /**
   * One `mobilecli` call of a run's mobile tool, by the run's own token. Checked against the
   * allow-list here.
   */
  async exec(token: string | null, args: readonly string[]): Promise<JobResult | null> {
    if (token === null || !token.startsWith(RUN_TOKEN_PREFIX)) return null;
    const binding = this.#tokens.get(sha(token));
    if (binding === undefined) return null;
    const fail = (exit: number, stderr: string): JobResult => ({
      exit,
      stderr,
      body: Buffer.alloc(0),
    });
    await this.prepare(binding.runId);
    // A switch to the other platform in progress: the command goes to the device it ends with.
    if (binding.switching !== null) await binding.switching;
    if (binding.blocked !== null) return fail(1, binding.blocked.message);
    const device = binding.device;
    if (device === null) return fail(1, deviceBridgeText('start_failed'));
    const verdict = checkCli(args, {
      deviceId: device.id,
      allowedOrigins: binding.allowedOrigins(),
    });
    if (!verdict.ok) {
      this.#options.onEvent?.({
        type: 'refused',
        userId: binding.userId,
        computerId: binding.computer.computerId,
        detail: verdict.reason,
      });
      return fail(
        EXIT_REFUSED,
        'Bu işlem cihaz köprüsünde izinli değil (' + verdict.reason + '). Yeniden deneme.',
      );
    }
    const sent = [...args];
    const wait =
      verdict.operation === 'screenshot'
        ? this.#wait('screenshot', verdict.timeoutMs)
        : verdict.operation === 'agent install'
          ? this.#wait('install', verdict.timeoutMs)
          : this.#wait('cli', verdict.timeoutMs);
    const result = await this.#send(binding.computer, 'cli', sent, 'action', wait);
    if (verdict.devices && result.exit === 0)
      return { ...result, body: narrowDevices(result.body, device.id) };
    // What is on the screen and in the device's logs may hold a value typed from the vault (a
    // field that is not a password field shows it): the model gets the reference, not the value.
    if (textOutput(sent))
      return {
        ...result,
        stderr: binding.mask(result.stderr),
        body: maskOutput(result.body, binding.mask),
      };
    return result;
  }

  /** The live view's frame of a run's device (JPEG), on the frame lane; null when none. */
  async frame(runId: string): Promise<{ body: Buffer; platform: 'android' | 'ios' } | null> {
    const binding = this.#runs.get(runId);
    if (binding === undefined || binding.device === null || binding.blocked !== null) return null;
    const { id, platform } = binding.device;
    const result = await this.#send(
      binding.computer,
      'cli',
      ['screenshot', '--device', id, ...FRAME_ARGS],
      'frame',
      this.#wait('screenshot', 25_000),
    );
    return result.exit === 0 && result.body.length > 0 ? { body: result.body, platform } : null;
  }

  /** The run is over: its token dies and the computer is free for the next one. */
  release(runId: string): void {
    const binding = this.#runs.get(runId);
    if (binding === undefined) return;
    this.#runs.delete(runId);
    for (const [key, other] of this.#tokens) if (other === binding) this.#tokens.delete(key);
    const computer = binding.computer;
    if (computer.runId === runId) {
      computer.runId = null;
      computer.lastRunAt = this.#now();
    }
    this.#options.onEvent?.({
      type: 'released',
      userId: binding.userId,
      computerId: computer.computerId,
    });
    void this.#send(computer, 'release', [], 'action', this.#wait('release', 10_000));
  }

  /** Is this run bound to a computer? */
  bound(runId: string): boolean {
    return this.#runs.has(runId);
  }

  /** Shutdown: every bridge is told to come back later; nothing waits any more. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const computer of this.#computers.values()) {
      this.#end(computer, 'shutdown');
      this.#drop(computer);
    }
    this.#tokens.clear();
    this.#runs.clear();
  }
}

/** A checked session (opaque outside the hub). */
export interface BridgeSession {
  readonly computer: unknown;
}
