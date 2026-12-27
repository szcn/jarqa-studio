/**
 * Local-first value with server sync.
 *
 * Every change is written to local storage synchronously (so it survives a refresh even when
 * the server is down) and then pushed to the server, optionally debounced. A `dirty` flag in
 * the local record marks changes the server has not acknowledged. `reconcile()` is called
 * whenever the server becomes reachable:
 *
 *   dirty            -> push the local value (offline edits win)
 *   clean            -> pull the server value and adopt it
 *   server has none  -> keep the local value and push it (a missing server value never erases)
 */
export type SyncStatus =
  /** Nothing to report: value untouched since load. */
  | 'idle'
  /** A change is waiting for, or in, a server write. */
  | 'pending'
  /** The server holds the current value. */
  | 'synced'
  /** The current value exists only in this browser. */
  | 'local';

export interface SaveOptions {
  /** The page is being hidden or closed: the request must be able to outlive it. */
  keepalive?: boolean;
}

export interface SyncedRemote<T> {
  /** Resolves to undefined when the server has no value yet. */
  load(): Promise<T | undefined>;
  save(value: T, options?: SaveOptions): Promise<void>;
}

/** Failed saves are retried after 2s, 4s, 8s, 16s, then every 30s until one succeeds. */
export const RETRY_MIN_MS = 2000;
export const RETRY_MAX_MS = 30_000;
export function retryDelay(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(Math.max(0, failures - 1), 10));
}

/**
 * How long after a successful save its change event is still expected. The server announces
 * every write on the event stream, including ours; that echo must not trigger a re-read.
 */
export const ECHO_WINDOW_MS = 5000;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SyncedValueOptions<T> {
  storageKey: string;
  storage?: KeyValueStorage | undefined;
  remote: SyncedRemote<T>;
  /** Validates anything read from storage or the server. Return undefined to reject. */
  parse(raw: unknown): T | undefined;
  fallback: T;
  debounceMs?: number;
  /** When it returns false, writes skip the network and are marked local immediately. */
  isOnline?: () => boolean;
  equals?: (a: T, b: T) => boolean;
  onError?: (error: unknown) => void;
  /** Return false for failures a retry cannot fix (the server rejected the value itself). */
  isRetryable?: (error: unknown) => boolean;
}

export interface SyncedSnapshot<T> {
  value: T;
  status: SyncStatus;
}

interface LocalRecord {
  value: unknown;
  dirty: boolean;
}

function safeStorage(): KeyValueStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const jsonEquals = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class SyncedValue<T> {
  private readonly options: SyncedValueOptions<T>;
  private readonly storage: KeyValueStorage | undefined;
  private readonly equals: (a: T, b: T) => boolean;
  private readonly listeners = new Set<() => void>();
  private snapshot: SyncedSnapshot<T>;
  private dirty: boolean;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private keepalive = false;
  /** One token per own write whose change event has not arrived yet (oldest first). */
  private readonly expectedEchoes = new Set<symbol>();

  constructor(options: SyncedValueOptions<T>) {
    this.options = options;
    this.storage = options.storage ?? safeStorage();
    this.equals = options.equals ?? jsonEquals;
    const local = this.readLocal();
    this.dirty = local?.dirty ?? false;
    this.snapshot = {
      value: local ? local.value : options.fallback,
      status: this.dirty ? 'local' : 'idle',
    };
  }

  getSnapshot = (): SyncedSnapshot<T> => this.snapshot;

  get value(): T {
    return this.snapshot.value;
  }

  get hasUnsyncedChanges(): boolean {
    return this.dirty;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Records a user change: local first, then the server. */
  set(value: T): void {
    if (this.equals(value, this.snapshot.value)) return;
    this.revision += 1;
    this.dirty = true;
    this.writeLocal(value);
    if (this.options.isOnline?.() === false) {
      this.update(value, 'local');
      return;
    }
    this.update(value, 'pending');
    this.clearRetry();
    this.schedule();
  }

  /**
   * Pushes a pending change now instead of waiting for the debounce or a retry. With
   * `keepalive` the write is sent so that it survives the page being hidden or closed.
   */
  flush(options: SaveOptions = {}): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.clearRetry();
    this.keepalive = options.keepalive === true;
    if (!this.dirty) return this.inFlight ?? Promise.resolve();
    return this.push();
  }

  /**
   * The server announced a change to this value. When it is the echo of a write made here,
   * the value is already current and nothing is fetched; otherwise the server value is pulled.
   */
  remoteChanged(): Promise<void> {
    const [echo] = this.expectedEchoes;
    if (echo !== undefined) {
      this.expectedEchoes.delete(echo);
      return Promise.resolve();
    }
    return this.pull();
  }

  /** Called when the server becomes reachable (first contact, recovery, resync). */
  async reconcile(): Promise<void> {
    if (this.dirty) {
      await this.flush();
      return;
    }
    await this.pull();
  }

  /** Adopts the server value unless local changes are waiting. Used for server-sent change events. */
  async pull(): Promise<void> {
    if (this.dirty) return;
    const revision = this.revision;
    let remote: T | undefined;
    try {
      const raw = await this.options.remote.load();
      remote = raw === undefined ? undefined : this.options.parse(raw);
    } catch (error) {
      this.options.onError?.(error);
      return;
    }
    // The user changed the value while we were loading: their change wins.
    if (this.dirty || revision !== this.revision) return;
    if (remote === undefined) {
      if (this.equals(this.snapshot.value, this.options.fallback)) {
        this.update(this.snapshot.value, 'idle');
        return;
      }
      this.dirty = true;
      this.writeLocal(this.snapshot.value);
      await this.push();
      return;
    }
    this.writeLocal(remote);
    this.update(this.equals(remote, this.snapshot.value) ? this.snapshot.value : remote, 'synced');
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.clearRetry();
    this.expectedEchoes.clear();
    this.listeners.clear();
  }

  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** A save failed although the server looked reachable: try again later, backing off. */
  private scheduleRetry(error: unknown): void {
    this.clearRetry();
    if (this.options.isRetryable?.(error) === false) return;
    this.failures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      // Offline: the reconcile that follows the reconnect pushes the change instead.
      if (!this.dirty || this.options.isOnline?.() === false) return;
      void this.push();
    }, retryDelay(this.failures));
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const delay = this.options.debounceMs ?? 0;
    if (delay <= 0) {
      void this.push();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.push();
    }, delay);
  }

  private push(): Promise<void> {
    // One write at a time; a change made during a write triggers exactly one follow-up write.
    this.inFlight ??= (async () => {
      try {
        while (this.dirty) {
          const revision = this.revision;
          const value = this.snapshot.value;
          this.update(value, 'pending');
          const echo = Symbol('echo');
          this.expectedEchoes.add(echo);
          try {
            await this.options.remote.save(value, this.keepalive ? { keepalive: true } : undefined);
          } catch (error) {
            this.expectedEchoes.delete(echo);
            this.options.onError?.(error);
            this.update(this.snapshot.value, 'local');
            this.scheduleRetry(error);
            return;
          }
          // The echo normally arrives within milliseconds; stop waiting for one that never does.
          setTimeout(() => this.expectedEchoes.delete(echo), ECHO_WINDOW_MS);
          this.failures = 0;
          this.clearRetry();
          if (revision === this.revision) {
            this.dirty = false;
            this.writeLocal(value);
            this.update(this.snapshot.value, 'synced');
          }
        }
      } finally {
        this.inFlight = undefined;
        this.keepalive = false;
      }
    })();
    return this.inFlight;
  }

  private update(value: T, status: SyncStatus): void {
    if (value === this.snapshot.value && status === this.snapshot.status) return;
    this.snapshot = { value, status };
    for (const listener of [...this.listeners]) listener();
  }

  private readLocal(): { value: T; dirty: boolean } | undefined {
    try {
      const raw = this.storage?.getItem(this.options.storageKey);
      if (raw === null || raw === undefined) return undefined;
      const record = JSON.parse(raw) as LocalRecord;
      if (typeof record !== 'object' || record === null) return undefined;
      const value = this.options.parse(record.value);
      return value === undefined ? undefined : { value, dirty: record.dirty === true };
    } catch {
      return undefined;
    }
  }

  private writeLocal(value: T): void {
    try {
      const record: LocalRecord = { value, dirty: this.dirty };
      this.storage?.setItem(this.options.storageKey, JSON.stringify(record));
    } catch {
      // Storage full or blocked: the in-memory value still works for this session.
    }
  }
}
