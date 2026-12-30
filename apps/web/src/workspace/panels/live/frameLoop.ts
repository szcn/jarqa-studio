import { isRunTerminal, type RunState } from '@studio/contracts';
import type { LiveFrameImage } from '../../../api/testRuns';
import type { RunFrame } from '../../../connection/monitor';

/**
 * The live browser picture of one run, without React: when to read a frame, which one is drawn,
 * and when its object URL is released. The panel only renders `FrameLoopState`.
 *
 * Rules:
 * - A `run.frame` notice of this run asks for a read. Notices are not queued: while a read is
 *   under way any number of them become ONE follow-up read, and reads start at most once per
 *   `minIntervalMs` (about two frames a second). The follow-up reads "the newest frame", so the
 *   newest one is never lost.
 * - Only the newest sequence is drawn: an answer older than the frame on screen is dropped.
 * - Exactly one object URL is alive at a time; the previous one is revoked as soon as it is
 *   replaced, hidden, or the loop is disposed. An answer that arrives after `dispose` makes none.
 * - A `sensitive` frame gets no object URL until the user asks (`reveal`). The choice holds
 *   while the frames stay sensitive; a frame that turns sensitive again after a plain one is
 *   hidden again. A new run starts a new loop, so the choice never outlives its run.
 * - When the newest frame the loop has been told about (notice or run detail) is sensitive and
 *   the user has not asked, the picture is not even READ: the frame is shown from its facts
 *   alone, without an image, and the read happens on `reveal`.
 */

/** Reads start at most this often: about two frames a second, the rate the server produces. */
export const FRAME_MIN_INTERVAL_MS = 500;
/**
 * Without a newer frame for this long the panel says the picture has not changed. The server
 * produces a frame only when the picture changes, so an old frame of a working run is still
 * what the browser shows: it stays live, with this note.
 */
export const FRAME_QUIET_AFTER_MS = 10_000;

/** What the events and the run detail say about a frame; the image itself has no address. */
export interface FrameMeta {
  sequence: number;
  capturedAt: string;
  url: string;
  title: string;
  sensitive: boolean;
  /** False: the run's browser is closed and this is its last frame. Absent: open. */
  browserOpen?: boolean;
}

export interface ShownFrame {
  sequence: number;
  /** ISO time the browser produced the frame. */
  capturedAt: string;
  sensitive: boolean;
  /** Object URL of the picture. Null: a sensitive frame the user has not asked to see. */
  src: string | null;
  /** Address and title of the page, when known for this frame. */
  url: string | null;
  title: string | null;
  /** Which kind of device this is a picture of; null for a browser's. */
  platform: LiveFrameImage['platform'];
}

export interface FrameLoopState {
  /** `loading`: the first read has not answered. `empty`: the run has no frame (404). */
  phase: 'loading' | 'empty' | 'ready';
  frame: ShownFrame | null;
  /** The user asked to see sensitive frames of this run. */
  revealed: boolean;
  /** The last read failed (the frame on screen, if any, is kept and is not live). */
  error: unknown;
  /**
   * What the server said last (a frame notice or the run detail, whichever came later) about
   * the run's browser: false once its context closed, true again when the agent reopens it.
   */
  browserOpen: boolean;
}

export const INITIAL_FRAME_STATE: FrameLoopState = {
  phase: 'loading',
  frame: null,
  revealed: false,
  error: null,
  browserOpen: true,
};

export interface FrameLoopOptions {
  runId: string;
  fetchFrame(runId: string): Promise<LiveFrameImage | null>;
  /** `connectionMonitor.onFrame`: frames of every run; the loop keeps its own. */
  subscribe(listener: (frame: RunFrame) => void): () => void;
  onChange(state: FrameLoopState): void;
  createUrl?(blob: Blob): string;
  revokeUrl?(url: string): void;
  now?(): number;
  minIntervalMs?: number;
}

export interface FrameLoop {
  getState(): FrameLoopState;
  /** Reads the newest frame (first read, reconnect, the run ended). Coalesced like a notice. */
  refresh(): void;
  /** Address and title from the run detail (`TestRunDetailResponse.frame`). */
  setMeta(meta: FrameMeta): void;
  reveal(): void;
  hide(): void;
  /** Stops listening, cancels the pending read and releases the object URL. */
  dispose(): void;
}

const META_KEPT = 16;

export function createFrameLoop(options: FrameLoopOptions): FrameLoop {
  const {
    runId,
    fetchFrame,
    onChange,
    createUrl = (blob) => URL.createObjectURL(blob),
    revokeUrl = (url) => URL.revokeObjectURL(url),
    now = Date.now,
    minIntervalMs = FRAME_MIN_INTERVAL_MS,
  } = options;

  let state = INITIAL_FRAME_STATE;
  let disposed = false;
  let inFlight = false;
  let queued = false;
  let lastStartedAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const metas = new Map<number, FrameMeta>();

  function set(change: Partial<FrameLoopState>) {
    state = { ...state, ...change };
    onChange(state);
  }

  function release(frame: ShownFrame | null) {
    if (frame?.src) revokeUrl(frame.src);
  }

  function remember(meta: FrameMeta) {
    metas.set(meta.sequence, meta);
    while (metas.size > META_KEPT) metas.delete(Math.min(...metas.keys()));
    const browserOpen = meta.browserOpen !== false;
    if (browserOpen !== state.browserOpen) set({ browserOpen });
  }

  /** Address and title are only shown for the frame they were reported with. */
  function describe(sequence: number): Pick<ShownFrame, 'url' | 'title'> {
    const meta = metas.get(sequence);
    return { url: meta?.url ?? null, title: meta?.title ?? null };
  }

  function accept(image: LiveFrameImage | null) {
    if (image === null) {
      // 404: no browser was opened. A frame already on screen stays (it is not live any more).
      set(state.frame === null ? { phase: 'empty', error: null } : { error: null });
      return;
    }
    const shown = state.frame;
    if (shown !== null) {
      if (image.sequence < shown.sequence) return set({ error: null });
      const sameHidden = image.sensitive && !state.revealed && shown.src === null;
      const sameDrawn = shown.src !== null && shown.sensitive === image.sensitive;
      if (image.sequence === shown.sequence && (sameHidden || sameDrawn)) {
        return set({ error: null });
      }
    }
    // Sensitive again after a plain frame (or for the first time): hidden until asked again.
    const revealed = image.sensitive ? state.revealed && shown?.sensitive === true : state.revealed;
    const draw = !image.sensitive || revealed;
    const frame: ShownFrame = {
      sequence: image.sequence,
      capturedAt: image.capturedAt,
      sensitive: image.sensitive,
      src: draw ? createUrl(image.blob) : null,
      platform: image.platform,
      ...describe(image.sequence),
    };
    release(shown);
    set({ phase: 'ready', frame, revealed, error: null });
  }

  async function load() {
    inFlight = true;
    queued = false;
    lastStartedAt = now();
    try {
      const image = await fetchFrame(runId);
      // A sensitive frame announced while this read was under way stays hidden.
      if (!disposed && !withhold()) accept(image);
    } catch (error) {
      if (!disposed) set({ error });
    } finally {
      inFlight = false;
      if (!disposed && queued) request();
    }
  }

  /**
   * The newest frame known is sensitive and the user has not asked to see it: show its facts
   * without reading the picture. True when the read must not happen.
   */
  function withhold(): boolean {
    if (metas.size === 0) return false;
    const meta = metas.get(Math.max(...metas.keys()));
    if (meta === undefined || !meta.sensitive) return false;
    const shown = state.frame;
    if (shown !== null && shown.sequence > meta.sequence) return false;
    if (state.revealed && shown?.sensitive === true) return false;
    if (shown !== null && shown.sequence === meta.sequence && shown.src === null) return true;
    release(shown);
    set({
      phase: 'ready',
      revealed: false,
      error: null,
      frame: {
        sequence: meta.sequence,
        capturedAt: meta.capturedAt,
        sensitive: true,
        src: null,
        url: meta.url,
        title: meta.title,
        platform: null,
      },
    });
    return true;
  }

  function request() {
    if (disposed) return;
    if (withhold()) return;
    if (inFlight) {
      queued = true;
      return;
    }
    if (timer !== null) return;
    const wait = lastStartedAt === null ? 0 : lastStartedAt + minIntervalMs - now();
    if (wait > 0) {
      // The wait is the pace itself: when it is over the read starts, whatever the clock says.
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, wait);
      return;
    }
    void load();
  }

  const unsubscribe = options.subscribe((frame) => {
    if (disposed || frame.runId !== runId) return;
    remember(frame);
    request();
  });

  return {
    getState: () => state,
    refresh: request,
    setMeta(meta) {
      if (disposed) return;
      remember(meta);
      const shown = state.frame;
      if (shown === null || shown.sequence !== meta.sequence) return;
      if (shown.url === meta.url && shown.title === meta.title) return;
      set({ frame: { ...shown, url: meta.url, title: meta.title } });
    },
    reveal() {
      if (disposed || state.revealed) return;
      set({ revealed: true });
      if (state.frame !== null && state.frame.src === null) request();
    },
    hide() {
      if (disposed || !state.revealed) return;
      const shown = state.frame;
      if (shown?.sensitive) {
        release(shown);
        set({ revealed: false, frame: { ...shown, src: null } });
      } else {
        set({ revealed: false });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      release(state.frame);
    },
  };
}

/* ---------------- "live" or "not live" ---------------- */

export type StaleReason = 'ended' | 'disconnected' | 'browser_closed' | 'paused' | 'waiting';

export interface FrameLiveness {
  live: boolean;
  /** Why the picture is not live. Null with `live: false`: the run's state is not known yet. */
  reason: StaleReason | null;
  /**
   * Live, but the picture has not changed for a while (the server sends a frame only when it
   * changes). A neutral note, never a reason to call the picture "not live".
   */
  quiet: boolean;
  /** Whole seconds since the frame was produced (never negative). */
  ageSeconds: number;
}

/**
 * A frame is called live when the run is known and still working and the event channel is open
 * (otherwise newer frames could not have been announced) and the run's browser is open. "Not
 * live" has exactly five causes: the run ended, the connection is down, the agent closed the
 * browser (the frame is its last one), the run is paused, or it waits for the user. The frame's
 * age is not one of them: a page that stands still produces no frames.
 */
export function frameLiveness(input: {
  capturedAt: string;
  now: number;
  /** Health answers and the event socket is open. */
  connected: boolean;
  /** Undefined: the run has not been read yet. */
  runState: RunState | undefined;
  /** False: the server said the run's browser is closed. Absent: open. */
  browserOpen?: boolean;
  quietAfterMs?: number;
}): FrameLiveness {
  const { capturedAt, now, connected, runState, quietAfterMs = FRAME_QUIET_AFTER_MS } = input;
  const ageMs = Math.max(0, now - Date.parse(capturedAt));
  const ageSeconds = Math.floor(ageMs / 1000);
  const stale = (reason: StaleReason | null): FrameLiveness => ({
    live: false,
    reason,
    quiet: false,
    ageSeconds,
  });
  if (runState !== undefined && isRunTerminal(runState)) return stale('ended');
  if (!connected) return stale('disconnected');
  if (runState === undefined) return stale(null);
  if (input.browserOpen === false) return stale('browser_closed');
  if (runState === 'paused') return stale('paused');
  if (runState === 'waiting_for_input') return stale('waiting');
  return { live: true, reason: null, quiet: ageMs > quietAfterMs, ageSeconds };
}
