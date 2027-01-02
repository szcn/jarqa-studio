/**
 * K-379: the device bridge's hub. A person's computer keeps a small bridge connected to Studio
 * (outbound long polling); a mobile run of THAT person sends the mobile tool's commands through
 * it. Everything is in memory: a restart drops the sessions and the bridges sign in again.
 *
 *  - A computer (`computerId`) belongs to the person whose key opened it; a run reaches only its
 *    owner's computers, one run per session at a time.
 *  - K-466: a Mac may be connected as two parts, one session per platform (`part`): an iPhone and
 *    an Android test then run there at the same time, each with its own lanes, state and run.
 *    People see and choose the machine (`machineId`), never a part. A run that comes while every
 *    computer of its owner that could take it is busy waits in line and starts by itself.
 *  - Two lanes per session, one job in flight on each: `action` (everything) and `frame` (the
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
  deviceBridgeSilentText,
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
/** K-466: the first Mac bridge that runs an iPhone and an Android test at the same time. */
export const PARALLEL_MAC_BRIDGE = 4;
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
  /** K-466: the machine, the same for both of its parts. Alone it is the `computerId`. */
  machineId: string;
  /** K-466: the one platform this session drives; null: the whole computer. */
  part: DeviceBridgePlatform | null;
  /** The bridge's version number. */
  version: number;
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
  /** The run that holds this computer (this part of it). */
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

/** What a run asks for: where it may run. */
interface Want {
  platform: RunPlatform;
  kind: RunDeviceKind;
  /** K-391: the device chosen by hand; empty: any. */
  deviceId: string;
  /** K-391: the computer (its `machineId`) chosen by hand; absent: any of the person's. */
  machineId?: string | undefined;
}

/** Why there is no device, as the sentence for the person. */
interface Refused {
  code: DeviceBridgeNoticeCode;
  message: string;
}

/** K-466: a run's place in line. */
interface Waiting {
  /** What it waits for: what it asked for or, on the way to the other platform, that one. */
  want: Want;
  /** A run that has begun and goes on with the other platform (`use`); false: it starts here. */
  moving: boolean;
  since: number;
  /** When it has waited long enough; null: it may wait as long as it takes (it has not begun). */
  until: number | null;
  /** Since when none of the person's computers could take it even when free; null: one could. */
  lostSince: number | null;
  /** Why the wait ended without a computer; null: it has one, or was stopped. */
  refused: Refused | null;
  /** Called once, when the wait is over. */
  wakers: Set<() => void>;
}

/** What one `prepare` came to. */
type Prepared =
  | { ok: true; device: DeviceBridgeDevice; iphoneNote: boolean; realOnSimulator: boolean }
  | { ok: false; code: DeviceBridgeNoticeCode; message: string; iphonePlugged?: boolean };

/** A bridge's "there is no such device here" (not: it would not start, or is not ready yet). */
const NOT_HERE: ReadonlySet<DeviceBridgeNoticeCode> = new Set([
  'no_phone',
  'no_emulator',
  'no_android',
  'no_ios',
]);

interface Binding {
  runId: string;
  userId: string;
  /** K-466: the conversation the run works in, for the line; null: not known. */
  conversationId: string | null;
  /** The computer the run has; while it waits, the one it would get as things stand. */
  computer: Computer;
  /** K-466: in line for a computer; null: it has one (or its wait is over, see `blocked`). */
  waiting: Waiting | null;
  want: Want;
  allowedOrigins: () => readonly string[];
  mask: (text: string) => string;
  device: DeviceBridgeDevice | null;
  /** Why the run cannot use a device (the sentence shown to the person); null while it can. */
  blocked: Refused | null;
  prepared: Promise<void> | null;
  /** The switch to another platform in progress (`use`), if any. */
  switching: Promise<void> | null;
  /**
   * K-466: until when this move may wait, set by its first wait: the way there, the way back and
   * a second try share the one hour. Null: it has not waited, or the move is over (`settle`).
   */
  moveUntil: number | null;
  /** K-466: it stood in line at some time. */
  waited: boolean;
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
      | 'cli'
      | 'screenshot'
      | 'install'
      | 'prepare'
      | 'release'
      | 'app'
      | 'return'
      | 'returnTick'
      | 'move',
      number
    >
  >;
  onEvent?: (event: {
    /** `stale` (K-469): a part was still held by a run that no longer exists, and was let go. */
    type: 'connected' | 'closed' | 'prepared' | 'released' | 'refused' | 'app' | 'waits' | 'stale';
    userId: string;
    computerId: string;
    detail?: string;
  }) => void;
  /** K-466: somebody joined or left the line, or a place in it changed. */
  onLine?: () => void;
}

/** K-466: where a run that waits for a device stands. */
export interface DeviceLine {
  /** Runs of the same person before it for the same computer (the one that runs is not counted). */
  ahead: number;
  since: string;
  /** The platform it waits for; null: it named none and the computer takes either. */
  platform: DeviceBridgePlatform | null;
  computer: string;
  /** The conversation of the run that has the device, and that device's platform. */
  holder: { conversationId: string | null; platform: DeviceBridgePlatform | null };
  /** That run was stopped; the computer is still at the device it was getting ready for it. */
  stopped: boolean;
  /** It waits only because the bridge on that Mac is an old one. */
  afterUpdate: boolean;
  /** The test has begun and goes on with this platform when its turn comes. */
  moving: boolean;
  /**
   * K-469: no test has the computer; it is connected and has not said yet what devices it has.
   * Absent otherwise.
   */
  silent?: true;
}

/** A command of a run that is over: it is not sent. Nobody reads this but a log. */
const RUN_OVER_TEXT = 'Koşu bitti; komut cihaza gönderilmedi.';
/**
 * K-466: how long a run that has begun waits for the other platform. It holds a run slot of the
 * whole installation meanwhile; a test that waits to start holds nothing and has no limit.
 */
const MOVE_WAIT_MS = 60 * 60_000;
/** The newest of a machine's sessions, by one of their times. */
const newest = (all: readonly Computer[], time: 'lastSeen' | 'lastRunAt' | 'connectedAt'): number =>
  Math.max(...all.map((one) => one[time]));
/** An iPhone simulator's identity; an emulator's is its name, a phone's its serial number. */
const SIMULATOR_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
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
  /** K-466: the runs that wait for a computer, in the order they came. */
  #line: Binding[] = [];
  #lineTimer: NodeJS.Timeout | null = null;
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

  /** K-466: the person's machines, each with its session or its parts. */
  #machines(userId: string): Map<string, Computer[]> {
    const machines = new Map<string, Computer[]>();
    for (const computer of this.#of(userId))
      machines.set(computer.machineId, [...(machines.get(computer.machineId) ?? []), computer]);
    return machines;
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
    const machineId = request.part?.of ?? request.computerId;
    const part = request.part?.platform ?? null;
    const key = person.userId + '\n' + request.computerId;
    let computer = this.#computers.get(key);
    if (computer === undefined) {
      const machines = this.#machines(person.userId);
      machines.delete(machineId);
      if (machines.size >= DEVICE_BRIDGE_COMPUTERS_MAX) {
        // A computer that is gone and holds no run makes room; otherwise the sixth is refused.
        const gone = [...machines.values()]
          .filter((all) => all.every((one) => !this.#connected(one) && one.runId === null))
          .sort((x, y) => newest(x, 'lastSeen') - newest(y, 'lastSeen'))[0];
        if (gone === undefined) return { ok: false, reason: 'too_many' };
        for (const one of gone) this.#forget(one);
      }
      computer = {
        userId: person.userId,
        userName: person.name,
        computerId: request.computerId,
        machineId,
        part,
        version,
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
      // A bridge that went from one session to two (or back): what the old one said was about
      // something else.
      if (computer.part !== part) computer.state = null;
      computer.machineId = machineId;
      computer.part = part;
      computer.version = version;
      computer.name = request.computer;
      computer.os = request.os;
      computer.userName = person.name;
      computer.keySha = keySha;
      computer.connectedAt = this.#now();
      computer.lastSeen = this.#now();
      computer.closing = null;
    }
    // K-466: one bridge program runs on a machine, so a session for all of it means that the parts
    // it had are gone. One that still holds a run stays until the run gives it up.
    if (part === null)
      for (const other of this.#machines(person.userId).get(machineId) ?? [])
        if (other !== computer && other.runId === null) this.#forget(other);
    const token = SESSION_PREFIX + randomBytes(32).toString('base64url');
    computer.session = sha(token);
    this.#sessions.set(computer.session, computer);
    this.#options.onEvent?.({
      type: 'connected',
      userId: computer.userId,
      computerId: computer.computerId,
    });
    this.#advance();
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
    this.#idleAgain(computer, job);
  }

  /**
   * K-469: the job a computer was still doing for a run that no longer has it (`#leftover`) is
   * off its lane: the computer is free, and the line moves on now, not at its next beat (a test
   * that came within that second would otherwise get the device before the ones in line).
   */
  #idleAgain(computer: Computer, job: Job): void {
    if (computer.runId === null && (job.kind === 'prepare' || job.kind === 'app')) this.#advance();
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
      this.#idleAgain(computer, job);
      return true;
    }
    return false;
  }

  setState(session: BridgeSession, state: DeviceBridgeState): void {
    (session.computer as Computer).state = state;
    // K-466: a device that was missing may be there now.
    this.#advance();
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
      // A device command, the device's preparation, the app's installation and the goodbye wait
      // for the bridge to take them (it may be starting a device for minutes); a frame of the
      // live view does not (nobody waits for it, and frames must not pile up behind a computer
      // that is away).
      if (lane === 'action') this.#watch(computer, job);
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
      this.#idleAgain(computer, job);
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

  #wait(kind: keyof NonNullable<HubOptions['timeouts']>, fallback: number): number {
    return this.#options.timeouts?.[kind] ?? fallback;
  }

  /* ------------------------------ Studio's side ------------------------------ */

  /** One machine as its owner sees it: what its parts say, put together. */
  #view(parts: Computer[]): DeviceBridgeComputer {
    // What a computer said before it went away is not shown as if it were still so.
    const live = parts.filter((one) => this.#connected(one));
    const told = (platform: DeviceBridgePlatform): DeviceBridgePlatformState | null =>
      (live.find((one) => one.part === platform) ?? live.find((one) => one.part === null))?.state?.[
        platform
      ] ?? null;
    const first = live[0] ?? parts[0]!;
    const busy = parts.filter((one) => one.runId !== null);
    return {
      computerId: first.machineId,
      computer: first.name,
      os: first.os,
      connected: live.length > 0,
      busy: busy.length > 0,
      busyPlatforms: [
        ...new Set(busy.map((one) => this.#drives(one)).filter((platform) => platform !== null)),
      ],
      android: told('android'),
      ios: told('ios'),
      starting:
        live.map((one) => one.state?.starting ?? null).find((name) => name !== null) ?? null,
      iphonePlugged: live.some((one) => one.state?.iphonePlugged === true),
      devices: live.flatMap((one) => one.state?.devices ?? []),
      connectedAt: new Date(newest(live.length > 0 ? live : parts, 'connectedAt')).toISOString(),
      parallel: live.some((one) => one.part !== null),
      ...(live.length > 0 && this.#singleByAge(first) ? { parallelAfterUpdate: true } : {}),
    };
  }

  /** K-466: one test at a time there only because the bridge on that Mac is an old one. */
  #singleByAge(computer: Computer): boolean {
    return (
      computer.os === 'macos' && computer.part === null && computer.version < PARALLEL_MAC_BRIDGE
    );
  }

  /**
   * K-466: no run has this computer, and yet it is at work for the one that had it: it starts the
   * device that run asked for, or puts an app on it, and can do nothing else until that is done
   * (minutes). The device's platform, when it is known.
   */
  #leftover(computer: Computer): { platform: DeviceBridgePlatform | null } | null {
    const job = computer.runId === null ? computer.lanes.action.inFlight : null;
    // `prepare`: platform, kind, device. `app`: app, digest, platform, package.
    const asked =
      job?.kind === 'prepare' ? job.args[0] : job?.kind === 'app' ? job.args[2] : undefined;
    if (asked === undefined) return null;
    return { platform: asked === 'android' || asked === 'ios' ? asked : computer.part };
  }

  /** The platform of the device the run on this computer has, when that is known. */
  #drives(computer: Computer): DeviceBridgePlatform | null {
    if (computer.part !== null) return computer.part;
    const binding = computer.runId === null ? undefined : this.#runs.get(computer.runId);
    const platform = binding?.device?.platform ?? binding?.want.platform ?? 'any';
    return platform === 'any' ? null : platform;
  }

  /** The person's own computers and the one sentence that says where they stand. */
  view(
    userId: string,
    platform: RunPlatform = 'any',
    /** Düzeltme 8: the sentence is about this computer alone (a choice by hand). */
    computerId?: string,
  ): Omit<DeviceBridgeView, 'installMac' | 'installWindows'> {
    const machines = [...this.#machines(userId).values()].sort(
      (x, y) => newest(y, 'connectedAt') - newest(x, 'connectedAt'),
    );
    const picked = this.#pick(userId, { platform, kind: '', deviceId: '', machineId: computerId });
    return {
      available: true,
      // K-466: a test that is asked for now starts, or waits in line by itself: nothing to do.
      code: picked.ok || picked.busy !== undefined ? 'ready' : picked.code,
      message: picked.ok ? deviceBridgeText('ready') : picked.message,
      computers: machines.map((parts) => this.#view(parts)),
    };
  }

  /**
   * K-391: the notice a run of this person would be refused with right now; null: it may start
   * (K-466: at once, or when the device it needs is free).
   */
  refusal(
    userId: string,
    want: { platform: RunPlatform; kind?: RunDeviceKind; deviceId?: string; machineId?: string },
  ): Refused | null {
    const picked = this.#pick(userId, { kind: '', deviceId: '', ...want });
    return picked.ok || picked.busy !== undefined
      ? null
      : { code: picked.code, message: picked.message };
  }

  /** The computers of everybody, for an administrator's overview: names only, no devices. */
  connectedCount(): number {
    return new Set(
      [...this.#computers.values()]
        .filter((computer) => this.#connected(computer))
        .map((computer) => computer.userId + '\n' + computer.machineId),
    ).size;
  }

  /** The person pressed "Bağlantıyı kes": that computer's bridge stops. False: not theirs. */
  disconnect(userId: string, machineId: string): boolean {
    const parts = this.#machines(userId).get(machineId);
    if (parts === undefined) return false;
    for (const computer of parts)
      if (computer.session === null) this.#computers.delete(userId + '\n' + computer.computerId);
      else this.#end(computer, 'stopped');
    return true;
  }

  /** The person's key was removed or replaced: every session it opened ends now. */
  keyChanged(userId: string): void {
    for (const computer of this.#of(userId))
      if (!this.#options.keyAlive(computer.keySha)) this.#end(computer, 'key_revoked');
  }

  /**
   * How well this computer, or this part of one, can do what a run asks for; 0: not at all. The
   * rule is the bridge's own: the device chosen by hand; a plugged phone unless a virtual device
   * is asked for, whichever computer of theirs it is plugged into; then what is ready before what
   * has to be started. Which device of a computer it is the bridge decides.
   */
  #fit(computer: Computer, want: Want): number {
    const { part, state } = computer;
    const of = (told: DeviceBridgePlatformState): number =>
      told === 'ready' ? 2 : told === 'startable' ? 1 : 0;
    // Connected a moment ago and not heard yet: it may (an iPhone only on a Mac).
    if (state === null) return want.platform === 'ios' && computer.os !== 'macos' ? 0 : 1;
    const has = (kind: DeviceBridgeDevice['kind']): boolean =>
      state.devices.some((device) => device.platform === 'android' && device.kind === kind);
    const android =
      want.kind === 'virtual'
        ? Math.min(of(state.android), has('emulator') ? 2 : 1)
        : has('phone')
          ? 3
          : of(state.android);
    if (part === null)
      return want.platform === 'ios'
        ? of(state.ios)
        : want.platform === 'android'
          ? android
          : Math.max(android, of(state.ios));
    if (want.deviceId !== '')
      return state.devices.some((device) => device.id === want.deviceId)
        ? 3
        : SIMULATOR_ID.test(want.deviceId) === (part === 'ios')
          ? 1
          : 0;
    // K-431: "on my phone", no platform named: the plugged phone, else the plugged iPhone, else
    // the Android part says what is missing.
    if (want.platform === 'any' && want.kind === 'real')
      return part === 'ios' ? Number(state.iphonePlugged === true) * 2 : has('phone') ? 3 : 1;
    return part === 'ios' ? of(state.ios) : android;
  }

  /**
   * The platform a request that names none gets on this computer, by the bridge's own rule: what
   * is ready goes before what has to be started, Android before the iPhone. Null: not told yet.
   */
  #means({ part, state }: Computer): DeviceBridgePlatform | null {
    if (part !== null || state === null) return part;
    const rank = { ready: 2, startable: 1 } as Partial<Record<DeviceBridgePlatformState, number>>;
    return (rank[state.ios] ?? 0) > (rank[state.android] ?? 0) ? 'ios' : 'android';
  }

  /** K-466: the other part of the same machine, when it is connected. */
  #beside(computer: Computer): Computer | null {
    return computer.part === null
      ? null
      : (this.#machines(computer.userId)
          .get(computer.machineId)
          ?.find(
            (one) => one.part !== null && one.part !== computer.part && this.#connected(one),
          ) ?? null);
  }

  /** The best of these for the run: its fit, then the computer used last, then Android first. */
  #best(among: readonly Computer[], want: Want): Computer {
    const machine = (computer: Computer, time: 'lastRunAt' | 'connectedAt'): number =>
      newest(this.#machines(computer.userId).get(computer.machineId) ?? [computer], time);
    return [...among].sort(
      (x, y) =>
        this.#fit(y, want) - this.#fit(x, want) ||
        machine(y, 'lastRunAt') - machine(x, 'lastRunAt') ||
        machine(y, 'connectedAt') - machine(x, 'connectedAt') ||
        Number(x.part === 'ios') - Number(y.part === 'ios'),
    )[0]!;
  }

  /**
   * The computer a run gets now. `busy`: none is free, and this one could take it when its test
   * is over. Neither: what is missing, as the sentence for the person.
   */
  #pick(
    userId: string,
    want: Want,
    /** A computer not heard yet is not given (a run in line waits until it says what it has). */
    sure = false,
  ):
    | { ok: true; computer: Computer }
    | {
        ok: false;
        code: DeviceBridgeNoticeCode;
        message: string;
        busy?: Computer;
        /** K-469: `busy` is held by nobody: it only has not said yet what it has (`sure`). */
        silent?: true;
      } {
    const mine = this.#of(userId).filter(
      (computer) => want.machineId === undefined || computer.machineId === want.machineId,
    );
    const blocked = (
      code: DeviceBridgeNoticeCode,
      names: Parameters<typeof deviceBridgeText>[1] = {},
    ) => ({ ok: false as const, code, message: deviceBridgeText(code, names) });
    if (mine.length === 0) return blocked('not_connected');
    const connected = mine.filter(
      (computer) =>
        this.#connected(computer) &&
        (computer.part === null || want.platform === 'any' || computer.part === want.platform),
    );
    if (connected.length === 0) {
      const last = [...mine].sort((x, y) => y.lastSeen - x.lastSeen)[0]!;
      return blocked('disconnected', { computer: last.name });
    }
    const fitting = connected.filter((computer) => this.#fit(computer, want) > 0);
    // K-466: a request that names no platform gets the one it would get if nothing else ran, and
    // waits for it: which platform a test runs on must not depend on what happens to be busy.
    const meant =
      want.platform === 'any' && want.deviceId === '' && fitting.length > 0
        ? this.#means(this.#best(fitting, want))
        : null;
    // A computer that has not said yet what it has is not taken for one that has that platform.
    const able = fitting.filter((one) => meant === null || this.#means(one) === meant);
    const free = able.filter(
      (computer) =>
        computer.runId === null &&
        this.#leftover(computer) === null &&
        (!sure || computer.state !== null),
    );
    if (free.length > 0) return { ok: true, computer: this.#best(free, want) };
    if (able.length > 0) {
      // K-469: one that a test really has goes before one that is free and only silent: the
      // first will come free, the second may never speak.
      const held = able.filter(
        (computer) => computer.runId !== null || this.#leftover(computer) !== null,
      );
      return {
        ok: false,
        code: 'device_busy',
        message: deviceBridgeText('device_busy'),
        busy: this.#best(held.length > 0 ? held : able, want),
        ...(held.length === 0 ? { silent: true as const } : {}),
      };
    }
    const best = this.#best(connected, want);
    // K-394: the sentence names the computer the device was looked for on; with several
    // connected and no device on any of them, all of them.
    return blocked(
      best.state === null
        ? 'needs_mac'
        : deviceBridgeNoticeOf(
            want.platform === 'ios' || best.part === 'ios' ? best.state.ios : best.state.android,
          ),
      {
        device: best.state?.starting ?? null,
        computer: best.name,
        computers: new Set(connected.map((computer) => computer.machineId)).size,
      },
    );
  }

  /* ------------------------------ the line (K-466) ------------------------------ */

  /** The run has this computer from now on; it is the one used last already while it runs. */
  #give(binding: Binding, computer: Computer): void {
    computer.runId = binding.runId;
    computer.lastRunAt = this.#now();
    binding.computer = computer;
  }

  /** Gives the computers that came free to the runs that wait for them, in the order they came. */
  #advance(): void {
    this.#sweep();
    if (this.#line.length === 0) return;
    for (const binding of [...this.#line]) {
      const waiting = binding.waiting;
      if (waiting === null) continue;
      const picked = this.#pick(binding.userId, waiting.want, true);
      if (picked.ok) {
        this.#give(binding, picked.computer);
        this.#outOfLine(binding);
      } else if (waiting.until !== null && this.#now() >= waiting.until) {
        this.#outOfLine(binding, picked);
      } else if (picked.busy !== undefined && picked.silent !== true) {
        waiting.lostSince = null;
        binding.computer = picked.busy;
      } else {
        // The computer went away (or its device did): the time a running test gets, then the end.
        // K-469: the same for one that is connected, free, and does not say what it has: a wait
        // for a test that does not exist would never end, and has no sentence.
        if (picked.busy !== undefined) binding.computer = picked.busy;
        waiting.lostSince ??= this.#now();
        if (this.#now() - waiting.lostSince < this.#wait('return', DEVICE_BRIDGE_RETURN_MS))
          continue;
        this.#outOfLine(
          binding,
          picked.busy === undefined
            ? picked
            : { code: 'disconnected', message: deviceBridgeSilentText(picked.busy.name) },
        );
      }
    }
    this.#options.onLine?.();
  }

  /**
   * K-469, the safety net: a run that is over holds nothing and waits for nothing. Every way
   * known to end a run gives its parts back; should one that is not known leave a part with the
   * id of a run that no longer exists, nothing would ever free it (the next tests of that
   * platform would wait for ever, without a sentence). It is let go here, and that is said once.
   * The job the bridge may still have for that run keeps the computer as after any stop
   * (`#leftover`).
   */
  #sweep(): void {
    if (this.#closed) return;
    for (const computer of this.#computers.values()) {
      const { runId } = computer;
      if (runId === null || this.#runs.has(runId)) continue;
      this.#free(computer, runId);
      this.#options.onEvent?.({
        type: 'stale',
        userId: computer.userId,
        computerId: computer.computerId,
      });
    }
    for (const binding of [...this.#line])
      if (!this.#runs.has(binding.runId)) this.#outOfLine(binding);
  }

  /**
   * K-469: would this free computer go to a test in line, if that test were asked now? One that
   * comes now does not take it from under that test (`bind`, `#moveTo`): the line is served in
   * the order the tests came. The question is not "which computer does the test in line look at":
   * with two computers it looks at the busy one, while the other has just connected and not said
   * what it has, or is heard again after a silence, and the line has not had its beat yet. It is
   * the line's own choice, without waiting for the computer's word (`sure`).
   */
  #awaited(computer: Computer, but: Binding | null = null): boolean {
    return this.#line.some((other) => {
      if (other === but || other.waiting === null || other.userId !== computer.userId) return false;
      const picked = this.#pick(other.userId, other.waiting.want);
      return picked.ok && picked.computer === computer;
    });
  }

  /** `moving`: the run has begun and goes on with the other platform: it waits an hour at most. */
  #intoLine(binding: Binding, want: Want, moving = false): Waiting {
    const now = this.#now();
    if (moving) binding.moveUntil ??= now + this.#wait('move', MOVE_WAIT_MS);
    binding.waited = true;
    const waiting: Waiting = {
      want,
      moving,
      since: now,
      until: moving ? binding.moveUntil : null,
      lostSince: null,
      refused: null,
      wakers: new Set(),
    };
    binding.waiting = waiting;
    this.#line.push(binding);
    // A computer may come back, or go away, without a run that ends.
    this.#lineTimer ??= setInterval(() => this.#advance(), this.#wait('returnTick', 1000));
    this.#lineTimer.unref?.();
    this.#options.onEvent?.({
      type: 'waits',
      userId: binding.userId,
      computerId: binding.computer.computerId,
      detail: want.platform,
    });
    this.#options.onLine?.();
    return waiting;
  }

  /** `refused`: it gets no computer. A run that waited to start is blocked with it. */
  #outOfLine(binding: Binding, refused: Refused | null = null): void {
    const { waiting } = binding;
    if (waiting === null) return;
    this.#line = this.#line.filter((other) => other !== binding);
    if (this.#line.length === 0 && this.#lineTimer !== null) {
      clearInterval(this.#lineTimer);
      this.#lineTimer = null;
    }
    waiting.refused = refused === null ? null : { code: refused.code, message: refused.message };
    if (!waiting.moving) binding.blocked = waiting.refused;
    binding.waiting = null;
    for (const wake of waiting.wakers) wake();
  }

  /** Does the run wait for a computer? */
  waiting(runId: string): boolean {
    return (this.#runs.get(runId)?.waiting ?? null) !== null;
  }

  /**
   * Resolves when the run has its computer, will not get one (`runInfo().blocked`), or is over
   * (`release` ends the wait too).
   */
  async turn(runId: string): Promise<void> {
    const waiting = this.#runs.get(runId)?.waiting ?? null;
    if (waiting !== null) await new Promise<void>((resolve) => waiting.wakers.add(resolve));
  }

  /** The conversations whose run waits for a device. */
  waitingConversations(): string[] {
    return this.#line.flatMap((binding) => binding.conversationId ?? []);
  }

  /**
   * Where this conversation's run stands in the line; null: it waits for no device, or not for
   * another test (the computer is away for a moment).
   */
  lineOf(conversationId: string): DeviceLine | null {
    const at = this.#line.findIndex((binding) => binding.conversationId === conversationId);
    const binding = this.#line[at];
    const waiting = binding?.waiting ?? null;
    if (binding === undefined || waiting === null) return null;
    const { computer } = binding;
    const { want, moving } = waiting;
    const named = want.platform === 'any' ? null : want.platform;
    const platform = named ?? computer.part;
    const holder = computer.runId === null ? undefined : this.#runs.get(computer.runId);
    const leftover = this.#leftover(computer);
    // K-469: nobody has it, and it waits all the same: the computer has not said what it has.
    const silent =
      holder === undefined &&
      leftover === null &&
      computer.runId === null &&
      computer.state === null &&
      this.#connected(computer);
    if (
      (holder === undefined && leftover === null && !silent) ||
      (computer.part ?? platform) !== platform
    )
      return null;
    const held = leftover === null ? this.#drives(computer) : leftover.platform;
    return {
      ahead: this.#line.slice(0, at).filter((other) => other.computer === computer).length,
      since: new Date(waiting.since).toISOString(),
      platform,
      computer: computer.name,
      holder: { conversationId: holder?.conversationId ?? null, platform: held },
      stopped: leftover !== null,
      // The other platform is free; only the old bridge cannot drive both at once.
      afterUpdate:
        this.#singleByAge(computer) && platform !== null && held !== null && held !== platform,
      moving,
      ...(silent ? { silent: true as const } : {}),
    };
  }

  /**
   * K-469: the run of this conversation is in line and nothing could take it as things stand: the
   * computer is not connected, or the device it needs is not there (for a run on its way to the
   * other platform: that part is away). It gets the time a lost computer gets, and is told so
   * instead of waiting without a word. `seconds`: that time, not what is left of it. Null: it
   * does not wait, or waits for a test or for a computer's first word (`lineOf`).
   */
  absenceOf(conversationId: string): {
    ahead: number;
    since: string;
    platform: DeviceBridgePlatform | null;
    computer: string;
    moving: boolean;
    seconds: number;
  } | null {
    const at = this.#line.findIndex((binding) => binding.conversationId === conversationId);
    const binding = this.#line[at];
    const waiting = binding?.waiting ?? null;
    if (binding === undefined || waiting === null || waiting.lostSince === null) return null;
    // Connected, free and silent is told by `lineOf`: another sentence, the same time.
    if (this.lineOf(conversationId)?.silent === true) return null;
    return {
      ahead: 0,
      since: new Date(waiting.since).toISOString(),
      platform: waiting.want.platform === 'any' ? null : waiting.want.platform,
      computer: binding.computer.name,
      moving: waiting.moving,
      seconds: Math.max(1, Math.ceil(this.#wait('return', DEVICE_BRIDGE_RETURN_MS) / 1000)),
    };
  }

  /**
   * Gives a run one of its owner's computers (chosen once, for the whole run) and a token of
   * its own. K-466: while another test of that person has it, the run waits in line (`turn`).
   * Throws `DeviceBridgeBlocked` when no computer of that person could take it at all.
   */
  bind(input: {
    runId: string;
    userId: string;
    /** The conversation the run works in: the line is told by it. */
    conversationId?: string | undefined;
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
    const want: Want = {
      platform: input.deviceId ? 'any' : input.platform,
      kind: input.deviceId ? '' : (input.kind ?? ''),
      deviceId: input.deviceId ?? '',
      machineId: input.computerId,
    };
    // K-469: a part that a vanished run still held is free before the choice is made.
    this.#sweep();
    const picked = this.#pick(input.userId, want);
    const computer = picked.ok ? picked.computer : picked.busy;
    if (computer === undefined)
      throw picked.ok ? new Error() : new DeviceBridgeBlocked(picked.code, picked.message);
    const token = RUN_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const binding: Binding = {
      runId: input.runId,
      userId: input.userId,
      conversationId: input.conversationId ?? null,
      computer,
      waiting: null,
      want,
      allowedOrigins: input.allowedOrigins,
      mask: input.mask ?? ((text) => text),
      device: null,
      blocked: null,
      prepared: null,
      switching: null,
      moveUntil: null,
      waited: false,
      reprepare: false,
      steadying: null,
      apps: new Map(),
      launched: new Set(),
      iphoneNote: false,
      realOnSimulator: false,
    };
    this.#tokens.set(sha(token), binding);
    this.#runs.set(input.runId, binding);
    // K-469: a free computer that a test in line waits for goes to that test first.
    const behind = picked.ok && this.#awaited(computer);
    if (picked.ok && !behind) this.#give(binding, computer);
    else this.#intoLine(binding, want);
    if (behind) this.#advance();
    return { token, computer: computer.name };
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
    /** K-466: the other part, while the run moves there. */
    computer = binding.computer,
  ): Promise<Prepared> {
    const result = await this.#send(
      computer,
      'prepare',
      args,
      'action',
      this.#wait('prepare', 240_000),
      binding.runId,
    );
    const block = (code: DeviceBridgeNoticeCode, device?: string | null) => ({
      ok: false as const,
      code,
      message: deviceBridgeText(code, { device, computer: computer.name }),
    });
    if (result.exit !== 0)
      return result.exit === EXIT_BRIDGE || !this.#connected(computer)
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
    const noIos = (): DeviceBridgeNoticeCode => (computer.os === 'macos' ? 'no_ios' : 'needs_mac');
    if (parsed.status !== 'ready' || parsed.device === null) {
      const code = parsed.status === 'ready' ? 'start_failed' : deviceBridgeNoticeOf(parsed.status);
      return {
        ...block(
          args[0] === 'ios' &&
            (code === 'no_phone' || code === 'no_emulator' || code === 'no_android')
            ? noIos()
            : code,
          parsed.failed ?? computer.state?.starting ?? null,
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
      computerId: computer.computerId,
      detail: parsed.device.platform + ' ' + parsed.device.kind,
    });
    return {
      ok: true,
      device: parsed.device,
      iphoneNote: parsed.iphonePlugged === true && parsed.device.kind === 'simulator',
      realOnSimulator,
    };
  }

  /**
   * The bridge chooses (and, when needed, starts) the run's device. Once per run; a run in line
   * waits for its computer first.
   */
  prepare(runId: string): Promise<void> {
    const binding = this.#runs.get(runId);
    if (binding === undefined) return Promise.resolve();
    binding.prepared ??= (async () => {
      await this.turn(runId);
      if (binding.blocked !== null || !this.#runs.has(runId)) return;
      const { kind, deviceId } = binding.want;
      const open = binding.want.platform === 'any' && deviceId === '';
      // K-466: a part drives one platform; the bridge of a whole computer chooses it.
      const platform = open ? (binding.computer.part ?? 'any') : binding.want.platform;
      // Platform, kind, device id. A device chosen by hand (K-391) is asked for by its id alone.
      let got = await this.#prepareOnce(
        binding,
        deviceId !== '' ? ['any', '', deviceId] : [platform, kind, ''],
      );
      // K-469: stopped while the bridge looked for the device (`release` leaves that job with
      // the bridge, so its answer still comes here): a run that is over asks for nothing more
      // and takes nothing, least of all the other part.
      if (!this.#runs.has(runId)) return;
      // K-431: "on my phone", no platform named, no Android phone, and an iPhone is plugged:
      // the iPhone was meant. The run goes to the iPhone simulator (asked for as iOS).
      if (
        !got.ok &&
        got.code === 'no_phone' &&
        got.iphonePlugged === true &&
        open &&
        platform === 'any' &&
        kind === 'real'
      )
        got = await this.#prepareOnce(binding, ['ios', 'real', '']);
      if (!this.#runs.has(runId)) return;
      // K-466: no platform was named and this part has no such device: the other part may. The
      // run has not begun: when another test has that part it waits as long as any other.
      if (!got.ok && open && NOT_HERE.has(got.code)) {
        const beside = this.#beside(binding.computer);
        if (beside !== null && this.#fit(beside, binding.want) > 0) {
          const moved = await this.#moveTo(binding, beside, [beside.part!, kind, ''], false);
          this.settle(runId);
          if (moved.ok) return;
        }
      }
      if (!got.ok) {
        // A wait that came to nothing has said why already.
        binding.blocked ??= { code: got.code, message: got.message };
        return;
      }
      this.#has(binding, got);
    })();
    return binding.prepared;
  }

  #has(binding: Binding, got: Prepared & { ok: true }): void {
    binding.device = got.device;
    binding.iphoneNote = got.iphoneNote;
    binding.realOnSimulator = got.realOnSimulator;
  }

  /**
   * K-466: the run goes on with the other part of its computer. Without a device there it keeps
   * what it had (the former part never let go of it). With one it still holds the former part,
   * in case it has to go back, until `settle`.
   *
   * While another test has that part the run waits for it in line, and holds nothing meanwhile:
   * two runs that each kept what the other one waits for would never end. `binding.device` is
   * null from then on until it has one again. The same when that part is not connected (`part` is
   * null): it gets the time a lost computer gets.
   */
  async #moveTo(
    binding: Binding,
    part: Computer | null,
    args: [DeviceBridgePlatform, RunDeviceKind, string],
    begun = true,
  ): Promise<Prepared> {
    // K-469: a run that is over takes no part and joins no line: nobody would give it back
    // (`release` has been and gone), and the next tests of that platform would wait for ever.
    if (!this.#runs.has(binding.runId))
      return { ok: false, code: 'disconnected', message: RUN_OVER_TEXT };
    if (
      part === null ||
      (part.runId !== null && part.runId !== binding.runId) ||
      this.#leftover(part) !== null ||
      // K-469: free, and a test in line waits for it: this run goes behind that one.
      (part.runId === null && this.#awaited(part, binding))
    ) {
      const refused = await this.#lineUp(binding, args, begun);
      if (refused !== null) return { ok: false, ...refused };
      const got = await this.#prepareOnce(binding, args);
      if (got.ok) this.#has(binding, got);
      return got;
    }
    const former = binding.computer;
    part.runId = binding.runId;
    const got = await this.#prepareOnce(binding, args, part);
    // Stopped meanwhile: `release` freed every part that carried the run's id, this one too.
    // K-469: nothing is done to the part from here on; by now it may be the next test's.
    if (!this.#runs.has(binding.runId)) return got;
    if (got.ok) {
      binding.computer = part;
      this.#has(binding, got);
      // What was known to need asking again was the former part's device.
      binding.reprepare = false;
    } else if (part !== former) {
      this.#free(part, binding.runId);
      this.#advance();
    }
    return got;
  }

  /**
   * K-466: the run lets go of the part it has and waits for the one of this platform. Null: it
   * has it now; otherwise why not, and it holds nothing.
   */
  async #lineUp(
    binding: Binding,
    [platform, kind, deviceId]: [DeviceBridgePlatform, RunDeviceKind, string],
    /** The run has begun: it waits an hour at most, and its sentence says that it goes on. */
    begun = true,
  ): Promise<Refused | null> {
    // K-469: only a run that is alive comes here: `#moveTo` has just looked, and `use` looks
    // before `#goBack`, with nothing awaited in between. A run that is over never joins the line
    // (nobody would take it out again; the safety net of `#advance` would).
    const { machineId } = binding.computer;
    binding.device = null;
    binding.reprepare = false;
    for (const computer of this.#computers.values())
      if (computer.runId === binding.runId) this.#free(computer, binding.runId);
    const waiting = this.#intoLine(binding, { platform, kind, deviceId, machineId }, begun);
    this.#advance();
    await this.turn(binding.runId);
    // Stopped while it waited: `release` took it out of the line.
    return this.#runs.has(binding.runId)
      ? waiting.refused
      : { code: 'disconnected', message: RUN_OVER_TEXT };
  }

  /**
   * The run takes up the device it had before a switch that came to nothing. Without that device
   * it cannot go on.
   */
  async #goBack(binding: Binding, previous: DeviceBridgeDevice): Promise<void> {
    const { computer } = binding;
    const { platform, id } = previous;
    const has =
      computer.runId === binding.runId && (computer.part === null || computer.part === platform);
    const refused = has ? null : await this.#lineUp(binding, [platform, '', id]);
    if (refused !== null) {
      // Nobody gave it back: the computer is away, or another test has it and the hour is over.
      binding.blocked = refused;
      return;
    }
    const back = await this.#prepareOnce(binding, [platform, '', id]);
    if (back.ok) {
      binding.device = back.device;
      binding.realOnSimulator = back.device.platform === 'ios' && binding.realOnSimulator;
    } else
      binding.blocked = {
        code: back.code === 'disconnected' ? 'disconnected' : 'device_gone',
        message: back.code === 'disconnected' ? back.message : deviceBridgeText('device_gone'),
      };
  }

  /** K-466: the run stays where it is now: the part it came from is free for the next one. */
  settle(runId: string): void {
    const binding = this.#runs.get(runId);
    if (binding === undefined) return;
    binding.moveUntil = null;
    const left = [...this.#computers.values()].filter(
      (computer) => computer.runId === runId && computer !== binding.computer,
    );
    for (const computer of left) this.#free(computer, runId);
    if (left.length > 0) this.#advance();
  }

  /**
   * Düzeltme 6: the run moves to a device of the other platform on the same computer (a job
   * that asks for both). When there is none, the run goes back to the device it had and keeps
   * working with it; the answer carries the sentence for the person. K-466: on a computer in two
   * parts nobody else gets the one it left before `settle`; when another test of that person has
   * the other one, this waits for its turn there (at most an hour).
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
    // One switch at a time: the device a command is checked against never changes under it.
    const switching = (binding.switching ?? Promise.resolve()).then(async () => {
      if (binding.blocked !== null) return { ok: false as const, ...binding.blocked };
      const previous = binding.device;
      if (previous !== null && previous.platform === platform)
        return { ok: true as const, device: previous };
      const args: [DeviceBridgePlatform, RunDeviceKind, string] = [
        platform,
        deviceId === '' ? binding.want.kind : '',
        deviceId,
      ];
      const { part } = binding.computer;
      let got: Prepared;
      if (part !== null && part !== platform)
        got = await this.#moveTo(binding, this.#beside(binding.computer), args);
      else {
        got = await this.#prepareOnce(binding, args);
        if (got.ok) this.#has(binding, got);
        // The bridge of a whole computer let go of the device it had.
        else binding.device = null;
      }
      if (got.ok) return { ok: true as const, device: got.device };
      if (previous !== null && binding.device === null && this.#runs.has(runId))
        await this.#goBack(binding, previous);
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
    /** K-466: it stood in line at some time. */
    waited: boolean;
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
          waited: binding.waited,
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
    this.#options.onEvent?.({
      type: 'released',
      userId: binding.userId,
      computerId: binding.computer.computerId,
    });
    // K-466: a run in line holds nothing. One that was just moving to the other part holds both.
    if (binding.waiting !== null) this.#outOfLine(binding);
    for (const computer of new Set([binding.computer, ...this.#computers.values()]))
      if (computer.runId === runId) this.#free(computer, runId);
    this.#advance();
    this.#options.onLine?.();
  }

  /** The run lets go of this computer: it is free for the next one. */
  #free(computer: Computer, runId: string): void {
    computer.runId = null;
    computer.lastRunAt = this.#now();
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
    // after the time a lost computer gets (the next run is in line until then: `#leftover`).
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
    for (const binding of [...this.#line]) this.#outOfLine(binding);
  }
}

/** A checked session (opaque outside the hub). */
export interface BridgeSession {
  readonly computer: unknown;
}
