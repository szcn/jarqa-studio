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
  DEVICE_BRIDGE_APP_WAIT_MS,
  DEVICE_BRIDGE_BLIP_TEXT,
  DEVICE_BRIDGE_RETURN_MS,
  DeviceBridgeAppResult,
  deviceBridgeAppText,
  DEVICE_BRIDGE_COMPUTERS_MAX,
  DEVICE_BRIDGE_POLL_SECONDS,
  DeviceBridgePrepareResult,
  deviceBridgeNoticeOf,
  deviceBridgeText,
} from '@studio/contracts';
import type {
  DeviceBridgeComputer,
  DeviceBridgeAppReason,
  DeviceBridgeDevice,
  DeviceBridgeNoticeCode,
  DeviceBridgePlatform,
  DeviceBridgePlatformState,
  DeviceBridgeSessionRequest,
  DeviceBridgeState,
  DeviceBridgeView,
} from '@studio/contracts';
import { checkCli, MOBILECLI_VERSION, narrowDevices } from './allowlist.ts';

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
  /** Düzeltme 8: the job never reached the bridge and the computer did not come back in time. */
  lost?: true;
}

interface Job {
  id: string;
  kind: 'cli' | 'prepare' | 'app' | 'release' | 'close';
  args: string[];
  lane: Lane;
  /** Null: no result is expected (`close`). */
  settle: ((result: JobResult) => void) | null;
  timer: NodeJS.Timeout | null;
  /**
   * Düzeltme 8: the job's own time starts when the bridge takes it, not when it is queued (a
   * command that arrives while the computer is away would run out before it was ever handed
   * over). Until then `patience` watches for the computer's return.
   */
  timeoutMs: number;
  patience: NodeJS.Timeout | null;
  /** The run the job was sent for; null: nobody's (`release`, `close`). */
  runId: string | null;
}

interface LaneState {
  queue: Job[];
  /** The open poll, if any. */
  waiter: ((job: Job | null) => void) | null;
  inFlight: Job | null;
  /** When the bridge last asked this lane for work in the session it has; null: not yet. */
  asked: number | null;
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
  /** Called on the next request of this computer: a run that waits for it to come back. */
  wakers: Set<() => void>;
  /**
   * K-413: the files only this computer may fetch, while it installs them: a mobile build that a
   * run of its owner found. Unlike an uploaded test app nobody else sees it.
   */
  offers: Map<string, FileOffer>;
}

/** `ended`: the installation is over (or its run is): a download still on its way breaks off. */
interface FileOffer {
  path: string;
  ended: AbortSignal;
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
  /** K-391: the device chosen by hand for the run's start; empty: the bridge chooses. */
  deviceId: string;
  /** The switch to another platform in progress (`use`), if any. */
  switching: Promise<void> | null;
  /** Düzeltme 8: the packages the run really opened, as `<platform>\n<package>`. */
  launched: Set<string>;
  /** The computer came back after a break: the device is asked for again before the next command. */
  reprepare: boolean;
  /** The wait for the computer to come back (and the `prepare` after it) in progress, if any. */
  steadying: Promise<void> | null;
  /** The test app put on the run's device, per app and device: once per run. */
  apps: Map<string, Promise<AppOutcome>>;
  iphoneNote: boolean;
  /** K-431: a real device was asked for and the run is on the iPhone simulator instead. */
  realOnSimulator: boolean;
}

/** What became of a test app on a run's device (`installApp`). */
export type AppOutcome =
  /** `kept`: did the device have the app before? Its data is still there then. Null: not told. */
  | { status: 'present' | 'installed'; kept: boolean | null; device: string }
  | { status: 'failed'; reason: DeviceBridgeAppReason; message: string };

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
  timeouts?: Partial<
    Record<
      'cli' | 'screenshot' | 'install' | 'prepare' | 'release' | 'app' | 'return' | 'returnTick',
      number
    >
  >;
  onEvent?: (event: {
    type: 'connected' | 'closed' | 'prepared' | 'released' | 'refused' | 'app';
    userId: string;
    computerId: string;
    detail?: string;
  }) => void;
}

/** A command of a run that is over: it is not sent. Nobody reads this but a log. */
const RUN_OVER_TEXT = 'Koşu bitti; komut cihaza gönderilmedi.';
const emptyLane = (): LaneState => ({ queue: [], waiter: null, inFlight: null, asked: null });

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
      // 2. teslim: the same while it downloads and installs the test app.
      computer.lanes.action.inFlight?.kind === 'app' ||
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
        wakers: new Set(),
        offers: new Map(),
      };
      this.#computers.set(key, computer);
    } else {
      // The same computer again: its new session takes the old one's place; what is queued (and
      // the run it holds) goes on with the new session.
      if (computer.session !== null) this.#sessions.delete(computer.session);
      for (const [name, lane] of Object.entries(computer.lanes) as [Lane, LaneState][]) {
        lane.waiter?.(null);
        lane.waiter = null;
        lane.queue = lane.queue.filter((job) => job.kind !== 'close');
        // 2. teslim: what was at the bridge when the old session ended is lost with it.
        this.#lostInFlight(computer, name);
      }
      this.#cameBack(computer);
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
    this.#wake(computer);
    return { computer };
  }

  /** K-413: the file a session may fetch now although it is no uploaded test app; null: none. */
  offered(session: BridgeSession, id: string): FileOffer | null {
    return (session.computer as Computer).offers.get(id) ?? null;
  }

  #wake(computer: Computer): void {
    const wakers = [...computer.wakers];
    computer.wakers.clear();
    for (const wake of wakers) wake();
  }

  /** The runs on this computer ask for their device again before the next command. */
  #cameBack(computer: Computer): void {
    for (const binding of this.#runs.values())
      if (binding.computer === computer && binding.device !== null) binding.reprepare = true;
    this.#wake(computer);
  }

  /**
   * 2. teslim: the job Studio handed to a lane never reached the bridge, or its answer never
   * will (the bridge asks a lane again only when it has nothing of that lane in hand). A device
   * command is NOT sent again (a tap must not go twice): its tool gets the sentence that tells
   * the model to read the screen again. `prepare` and `app` do no harm twice: they go back to
   * the head of the queue, unless their run is over.
   */
  #lostInFlight(computer: Computer, lane: Lane): void {
    const state = computer.lanes[lane];
    const job = state.inFlight;
    if (job === null) return;
    state.inFlight = null;
    const over = job.runId !== null && !this.#runs.has(job.runId);
    if (!over && (job.kind === 'prepare' || job.kind === 'app')) {
      // Its time starts again when the bridge takes it again.
      if (job.timer !== null) clearTimeout(job.timer);
      job.timer = null;
      state.queue.unshift(job);
      this.#watch(computer, job);
      return;
    }
    if (job.timer !== null) clearTimeout(job.timer);
    const settle = job.settle;
    job.settle = null;
    settle?.({
      exit: EXIT_BRIDGE,
      stderr:
        lane === 'action' && job.kind === 'cli' ? DEVICE_BRIDGE_BLIP_TEXT : this.#gone(computer),
      body: Buffer.alloc(0),
    });
    if (lane === 'action' && job.kind === 'cli') this.#cameBack(computer);
  }

  /** The next job's line for the bridge, or null (204) when nothing came in time. */
  next(session: BridgeSession, lane: Lane, signal: AbortSignal): Promise<string | null> {
    const computer = session.computer as Computer;
    const state = computer.lanes[lane];
    state.asked = this.#now();
    // A second poll on a lane replaces the first (a retry after a lost answer).
    state.waiter?.(null);
    state.waiter = null;
    // The bridge asks for work while Studio thinks a job of this lane is with it: it was lost.
    this.#lostInFlight(computer, lane);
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
        else {
          state.inFlight = job;
          this.#arm(computer, job);
        }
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
      runId: null,
      timer: null,
      timeoutMs: 0,
      patience: null,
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
        if (job.patience !== null) clearInterval(job.patience);
        job.patience = null;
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
    /** The run this is for: a run that is over sends nothing more to the device. */
    runId: string | null = null,
  ): Promise<JobResult> {
    if (runId !== null && !this.#runs.has(runId))
      return Promise.resolve({ exit: EXIT_BRIDGE, stderr: RUN_OVER_TEXT, body: Buffer.alloc(0) });
    if (computer.session === null || computer.closing !== null)
      return Promise.resolve({
        exit: EXIT_BRIDGE,
        stderr: this.#gone(computer),
        body: Buffer.alloc(0),
      });
    return new Promise((resolve) => {
      const job: Job = {
        id: this.#id(),
        kind,
        args,
        lane,
        settle: resolve,
        timer: null,
        timeoutMs,
        patience: null,
        runId,
      };
      const state = computer.lanes[lane];
      state.queue.push(job);
      // A device command, the device's preparation and the app's installation wait for the
      // bridge to take them; a frame of the live view and the goodbye do not (nobody waits for
      // those, and they must not pile up behind a computer that is away).
      if (lane === 'action' && (kind === 'cli' || kind === 'prepare' || kind === 'app'))
        this.#watch(computer, job);
      else this.#arm(computer, job);
      this.#pump(computer, lane);
    });
  }

  /** The job's own time limit, from now. */
  #arm(computer: Computer, job: Job): void {
    if (job.patience !== null) clearInterval(job.patience);
    job.patience = null;
    if (job.timer !== null || job.settle === null) return;
    const state = computer.lanes[job.lane];
    job.timer = setTimeout(() => {
      const settle = job.settle;
      job.settle = null;
      state.queue = state.queue.filter((other) => other !== job);
      if (state.inFlight === job) {
        state.inFlight = null;
        this.#pump(computer, job.lane);
      }
      settle?.({
        exit: EXIT_TIMEOUT,
        stderr: this.#connected(computer)
          ? 'Bilgisayar zamanında yanıt vermedi.'
          : this.#gone(computer),
        body: Buffer.alloc(0),
      });
    }, job.timeoutMs);
    job.timer.unref?.();
  }

  /**
   * Düzeltme 8: a queued job that the bridge has not taken yet. It waits as long as its lane
   * may still take it: while a job of the lane is with the bridge, and for 90 seconds after the
   * lane last asked for work (or the session began). Then the run is told that the connection
   * is lost. The lane's own asking counts, not the computer's: a bridge whose command loop is
   * stuck while its live view goes on asking would otherwise keep the job for ever.
   */
  #watch(computer: Computer, job: Job): void {
    if (job.patience !== null) return;
    const state = computer.lanes[job.lane];
    job.patience = setInterval(
      () => {
        if (job.settle === null || !state.queue.includes(job)) {
          if (job.patience !== null) clearInterval(job.patience);
          job.patience = null;
          return;
        }
        if (state.inFlight !== null || state.waiter !== null) return;
        const since = Math.max(state.asked ?? 0, computer.connectedAt);
        if (this.#now() < since + this.#wait('return', DEVICE_BRIDGE_RETURN_MS)) return;
        clearInterval(job.patience!);
        job.patience = null;
        state.queue = state.queue.filter((other) => other !== job);
        const settle = job.settle;
        job.settle = null;
        settle({
          exit: EXIT_BRIDGE,
          stderr: deviceBridgeText('connection_lost', { computer: computer.name }),
          body: Buffer.alloc(0),
          lost: true,
        });
      },
      this.#wait('returnTick', 1000),
    );
    job.patience.unref?.();
  }

  #wait(
    kind:
      'cli' | 'screenshot' | 'install' | 'prepare' | 'release' | 'app' | 'return' | 'returnTick',
    fallback: number,
  ): number {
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
  view(
    userId: string,
    platform: RunPlatform = 'any',
    /** Düzeltme 8: the sentence is about this computer alone (a choice by hand). */
    computerId?: string,
  ): Omit<DeviceBridgeView, 'installMac' | 'installWindows'> {
    const computers = this.#of(userId).sort((x, y) => y.connectedAt - x.connectedAt);
    const picked = this.#pick(userId, platform, computerId);
    return {
      available: true,
      code: picked.ok ? 'ready' : picked.code,
      message: picked.ok ? deviceBridgeText('ready') : picked.message,
      computers: computers.map((computer) => this.#view(computer)),
    };
  }

  /** K-391: the notice a run of this person would be refused with right now; null: it may start. */
  refusal(
    userId: string,
    platform: RunPlatform,
    computerId?: string,
  ): { code: DeviceBridgeNoticeCode; message: string } | null {
    const picked = this.#pick(userId, platform, computerId);
    return picked.ok ? null : { code: picked.code, message: picked.message };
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
    /** K-391: the computer chosen by hand; absent: the best of the person's. */
    computerId?: string,
  ):
    | { ok: true; computer: Computer }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string } {
    const mine = this.#of(userId).filter(
      (computer) => computerId === undefined || computer.computerId === computerId,
    );
    const blocked = (
      code: DeviceBridgeNoticeCode,
      names: Parameters<typeof deviceBridgeText>[1] = {},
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
      // K-394: the sentence names the computer the device was looked for on; with several
      // connected and no device on any of them, all of them.
      return blocked(deviceBridgeNoticeOf(state), {
        device: best.state.starting ?? null,
        computer: best.name,
        computers: free.length,
      });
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
    /** K-391: the computer, and the device on it, chosen by hand. */
    computerId?: string | undefined;
    deviceId?: string | undefined;
  }): { token: string; computer: string } {
    // A device chosen by hand decides the platform itself.
    const platform = input.deviceId ? 'any' : input.platform;
    const picked = this.#pick(input.userId, platform, input.computerId);
    if (!picked.ok) throw new DeviceBridgeBlocked(picked.code, picked.message);
    const token = RUN_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const binding: Binding = {
      runId: input.runId,
      userId: input.userId,
      computer: picked.computer,
      platform,
      kind: input.deviceId ? '' : (input.kind ?? ''),
      deviceId: input.deviceId ?? '',
      allowedOrigins: input.allowedOrigins,
      mask: input.mask ?? ((text) => text),
      device: null,
      blocked: null,
      prepared: null,
      switching: null,
      reprepare: false,
      steadying: null,
      apps: new Map(),
      launched: new Set(),
      iphoneNote: false,
      realOnSimulator: false,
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
    | { ok: true; device: DeviceBridgeDevice; iphoneNote: boolean; realOnSimulator: boolean }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string; iphonePlugged?: boolean }
  > {
    const result = await this.#send(
      binding.computer,
      'prepare',
      args,
      'action',
      this.#wait('prepare', 240_000),
      binding.runId,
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
    // K-431: an iPhone request is never answered with Android's sentence, whatever the bridge
    // said: on a Mac "no simulator", elsewhere "needs a Mac".
    const noIos = (): DeviceBridgeNoticeCode =>
      binding.computer.os === 'macos' ? 'no_ios' : 'needs_mac';
    if (parsed.status !== 'ready' || parsed.device === null) {
      const code = parsed.status === 'ready' ? 'start_failed' : deviceBridgeNoticeOf(parsed.status);
      return {
        ...block(
          args[0] === 'ios' &&
            (code === 'no_phone' || code === 'no_emulator' || code === 'no_android')
            ? noIos()
            : code,
          parsed.failed ?? binding.computer.state?.starting ?? null,
        ),
        iphonePlugged: parsed.iphonePlugged === true,
      };
    }
    if (args[0] === 'ios' && parsed.device.platform !== 'ios') return block(noIos());
    // K-391: the kind asked for is checked here too, whatever the bridge chose: a request for
    // an emulator never runs on a plugged phone, and a request for a phone never on an emulator.
    if (args[1] === 'virtual' && parsed.device.kind === 'phone') return block('no_emulator');
    // K-431: except the iPhone. A real iPhone cannot be driven yet, so the bridge answers an
    // iPhone request with the simulator even when a real one was asked for; that is accepted,
    // and the person is told (`realOnSimulator`).
    const realOnSimulator =
      args[0] === 'ios' && args[1] === 'real' && parsed.device.kind === 'simulator';
    if (args[1] === 'real' && parsed.device.kind !== 'phone' && !realOnSimulator)
      return block('no_phone');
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
      realOnSimulator,
    };
  }

  /** The bridge chooses (and, when needed, starts) the run's device. Once per run. */
  prepare(runId: string): Promise<void> {
    const binding = this.#runs.get(runId);
    if (binding === undefined) return Promise.resolve();
    binding.prepared ??= (async () => {
      // Platform, kind, device id. A device chosen by hand (K-391) is asked for by its id alone.
      let got = await this.#prepareOnce(
        binding,
        binding.deviceId !== ''
          ? ['any', '', binding.deviceId]
          : [binding.platform, binding.kind, ''],
      );
      // K-431: "on my phone", no platform named, no Android phone, and an iPhone is plugged:
      // the iPhone was meant. The run goes to the iPhone simulator (asked for as iOS).
      if (
        !got.ok &&
        got.code === 'no_phone' &&
        got.iphonePlugged === true &&
        binding.deviceId === '' &&
        binding.platform === 'any' &&
        binding.kind === 'real'
      )
        got = await this.#prepareOnce(binding, ['ios', 'real', '']);
      if (!got.ok) {
        binding.blocked = { code: got.code, message: got.message };
        return;
      }
      binding.device = got.device;
      binding.iphoneNote = got.iphoneNote;
      binding.realOnSimulator = got.realOnSimulator;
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
    /** One device of that platform, by id (going back to the device the run had). */
    deviceId = '',
  ): Promise<
    | { ok: true; device: DeviceBridgeDevice }
    | { ok: false; code: DeviceBridgeNoticeCode; message: string }
  > {
    const binding = this.#runs.get(runId);
    if (binding === undefined)
      return { ok: false, code: 'not_connected', message: deviceBridgeText('not_connected') };
    await this.prepare(runId);
    await this.#steady(binding);
    if (binding.blocked !== null) return { ok: false, ...binding.blocked };
    const previous = binding.device;
    if (previous !== null && previous.platform === platform) return { ok: true, device: previous };
    // One switch at a time: the device a command is checked against never changes under it.
    const switching = (binding.switching ?? Promise.resolve()).then(async () => {
      const got = await this.#prepareOnce(binding, [
        platform,
        deviceId === '' ? binding.kind : '',
        deviceId,
      ]);
      if (got.ok) {
        binding.device = got.device;
        binding.iphoneNote = got.iphoneNote;
        binding.realOnSimulator = got.realOnSimulator;
        return { ok: true as const, device: got.device };
      }
      if (previous !== null) {
        const back = await this.#prepareOnce(binding, [previous.platform, '', previous.id]);
        if (back.ok) {
          binding.device = back.device;
          binding.realOnSimulator = back.device.platform === 'ios' && binding.realOnSimulator;
        } else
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
    realOnSimulator: boolean;
  } | null {
    const binding = this.#runs.get(runId);
    return binding === undefined
      ? null
      : {
          computer: binding.computer.name,
          device: binding.device,
          blocked: binding.blocked,
          iphoneNote: binding.iphoneNote,
          realOnSimulator: binding.realOnSimulator,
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
    // Düzeltme 8: the tool's first question is the program's version. Studio knows it (the
    // version every bridge installs); the person's computer is not asked.
    if (args.length === 1 && args[0] === '--version')
      return {
        exit: 0,
        stderr: '',
        body: Buffer.from('mobilecli version ' + MOBILECLI_VERSION + '\n', 'utf8'),
      };
    await this.prepare(binding.runId);
    // A switch to the other platform in progress: the command goes to the device it ends with.
    if (binding.switching !== null) await binding.switching;
    // 2. teslim: a computer that is away gets 90 seconds to come back; new commands wait.
    await this.#steady(binding);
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
    const result = await this.#send(binding.computer, 'cli', sent, 'action', wait, binding.runId);
    if (result.lost === true) {
      binding.blocked ??= {
        code: 'connection_lost',
        message: deviceBridgeText('connection_lost', { computer: binding.computer.name }),
      };
      return fail(1, binding.blocked.message);
    }
    if (result.exit === 0) this.#noteLaunch(binding, device.platform, sent, result.body);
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

  /**
   * 2. teslim: a run's computer that is away gets 90 seconds, counted from its last request, to
   * come back; commands wait meanwhile. When it is back Studio asks for the same device again
   * (`prepare any "" <id>`). No return in time, or no device any more: the run cannot go on.
   */
  #steady(binding: Binding): Promise<void> {
    if (binding.blocked !== null) return Promise.resolve();
    const computer = binding.computer;
    if (binding.steadying === null && !binding.reprepare && this.#connected(computer))
      return Promise.resolve();
    binding.steadying ??= (async () => {
      const lost = (): void => {
        binding.blocked ??= {
          code: 'connection_lost',
          message: deviceBridgeText('connection_lost', { computer: computer.name }),
        };
      };
      if (!this.#connected(computer)) {
        binding.reprepare = binding.device !== null;
        const until = computer.lastSeen + this.#wait('return', DEVICE_BRIDGE_RETURN_MS);
        while (!this.#connected(computer)) {
          if (this.#closed || !this.#runs.has(binding.runId) || this.#now() >= until) return lost();
          await new Promise<void>((resolve) => {
            const wake = (): void => {
              clearTimeout(timer);
              computer.wakers.delete(wake);
              resolve();
            };
            const timer = setTimeout(wake, this.#wait('returnTick', 1000));
            timer.unref?.();
            computer.wakers.add(wake);
          });
        }
      }
      if (!binding.reprepare) return;
      binding.reprepare = false;
      const device = binding.device;
      if (device === null) return;
      const back = await this.#prepareOnce(binding, ['any', '', device.id]);
      if (back.ok) binding.device = back.device;
      else lost();
    })().finally(() => {
      binding.steadying = null;
    });
    return binding.steadying;
  }

  /**
   * 2. teslim: the bridge puts a test app on the run's device (job `app`: it downloads the file
   * from Studio, checks its digest and installs it; an app that is already there is left alone).
   * Once per app and device in a run. `file` (K-413): not an uploaded app; this computer alone may
   * fetch it, and only until the job or the run ends.
   */
  async installApp(
    runId: string,
    app: {
      id: string;
      sha256: string;
      platform: DeviceBridgePlatform;
      package: string;
      file?: string;
    },
  ): Promise<AppOutcome> {
    const binding = this.#runs.get(runId);
    const failed = (reason: DeviceBridgeAppReason, detail: string): AppOutcome => ({
      status: 'failed',
      reason,
      message: deviceBridgeAppText(reason, { device: binding?.device?.name ?? null, detail }),
    });
    if (binding === undefined) return failed('other', 'koşu bir bilgisayara bağlı değil');
    // A switch to the other platform in progress: the app goes to the device it ends with.
    if (binding.switching !== null) await binding.switching;
    const device = binding.device;
    if (device === null || device.platform !== app.platform)
      return failed('other', 'cihaz bu uygulamanın platformunda değil');
    const key = app.id + '\n' + device.id;
    const known = binding.apps.get(key);
    if (known !== undefined) return known;
    const run = (async (): Promise<AppOutcome> => {
      const { offers } = binding.computer;
      const offer = new AbortController();
      if (app.file !== undefined) offers.set(app.id, { path: app.file, ended: offer.signal });
      const result = await this.#send(
        binding.computer,
        'app',
        [app.id, app.sha256, app.platform, app.package],
        'action',
        this.#wait('app', DEVICE_BRIDGE_APP_WAIT_MS),
        binding.runId,
      ).finally(() => {
        offers.delete(app.id);
        offer.abort();
      });
      if (result.exit === EXIT_BRIDGE || (result.exit !== 0 && !this.#connected(binding.computer)))
        return {
          status: 'failed',
          reason: 'download',
          message: deviceBridgeText('connection_lost', { computer: binding.computer.name }),
        };
      if (result.exit === EXIT_TIMEOUT) return failed('timeout', '');
      let parsed: DeviceBridgeAppResult | null;
      try {
        parsed = DeviceBridgeAppResult.parse(JSON.parse(result.body.toString('utf8')));
      } catch {
        parsed = null;
      }
      // The bridge refuses (126) a value it cannot read; anything else without a body is its fault.
      if (parsed === null) return failed('other', 'köprü kurulumu yapamadı');
      if (parsed.status !== 'failed') {
        this.#options.onEvent?.({
          type: 'app',
          userId: binding.userId,
          computerId: binding.computer.computerId,
          detail: parsed.status + ' ' + app.platform,
        });
        const { status, detail } = parsed;
        const kept = status === 'present' || detail === 'kept' || (detail === 'new' ? false : null);
        return { status, kept, device: device.name };
      }
      return failed(parsed.reason ?? 'other', parsed.detail);
    })();
    binding.apps.set(key, run);
    return run;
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
      binding.runId,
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
    // Düzeltme 8: what the run still had in the queue does not reach the device after it (a
    // tap of a stopped test would land in the next one). What the bridge already took ends
    // by its own time; `close` and other runs' jobs stay.
    for (const state of Object.values(computer.lanes)) {
      const mine = state.queue.filter((job) => job.runId === runId);
      if (mine.length === 0) continue;
      state.queue = state.queue.filter((job) => job.runId !== runId);
      for (const job of mine) {
        if (job.timer !== null) clearTimeout(job.timer);
        if (job.patience !== null) clearInterval(job.patience);
        job.timer = null;
        job.patience = null;
        const settle = job.settle;
        job.settle = null;
        settle?.({ exit: EXIT_BRIDGE, stderr: RUN_OVER_TEXT, body: Buffer.alloc(0) });
      }
    }
    // K-413: an installation the bridge already took. Nobody waits for it any more: its file is
    // closed now, and the lane is free as soon as the bridge answers or asks again, at the latest
    // after the time a lost computer gets (the next run's `prepare` stands behind it).
    const busy = computer.lanes.action.inFlight;
    if (busy !== null && busy.kind === 'app' && busy.runId === runId) {
      const settle = busy.settle;
      busy.settle = () => undefined;
      if (busy.timer !== null) clearTimeout(busy.timer);
      busy.timer = null;
      busy.timeoutMs = Math.min(busy.timeoutMs, this.#wait('return', DEVICE_BRIDGE_RETURN_MS));
      this.#arm(computer, busy);
      settle?.({ exit: EXIT_BRIDGE, stderr: RUN_OVER_TEXT, body: Buffer.alloc(0) });
    }
    void this.#send(computer, 'release', [], 'action', this.#wait('release', 10_000));
  }

  /**
   * Düzeltme 8: which app the run really works in. A package counts once the run opened it
   * (`apps launch <package>` succeeded) or the device said it is in front.
   */
  #noteLaunch(
    binding: Binding,
    platform: DeviceBridgePlatform,
    args: readonly string[],
    body: Buffer,
  ): void {
    const note = (name: string): void => {
      if (binding.launched.size < 200) binding.launched.add(platform + '\n' + name);
    };
    if (args[0] !== 'apps') return;
    if (args[1] === 'launch' && typeof args[2] === 'string') note(args[2]);
    else if (args[1] === 'foreground')
      for (const name of body
        .subarray(0, 4096)
        .toString('utf8')
        .match(/[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+/g)
        ?.slice(0, 10) ?? [])
        note(name);
  }

  /** Did the run open this package on a device of this platform? */
  launched(runId: string, platform: DeviceBridgePlatform, name: string): boolean {
    return this.#runs.get(runId)?.launched.has(platform + '\n' + name) === true;
  }

  /** A run that cannot go on, with the sentence for the person (its test app was not installed). */
  block(runId: string, code: DeviceBridgeNoticeCode, message: string): void {
    const binding = this.#runs.get(runId);
    if (binding !== undefined) binding.blocked ??= { code, message };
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
