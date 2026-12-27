/**
 * C-03 (K-131): the time limits of an agent chain stop while the test run it drives is paused
 * or waits for the user's answer, the same way the run's own duration ceiling does (K-058).
 *
 * The execution engine holds the clock of the chain's top-level agent run (`RunCaller.agentRunId`
 * is always the root); every timer of the chain (the conversation turn, delegated runs) watches
 * that root id. Holds are counted: the engine may hold for the run's state and for a tool call
 * that waits at the pause gate at the same time.
 */
export class ClockHolds {
  readonly #counts = new Map<string, number>();
  readonly #watchers = new Map<string, Set<(held: boolean) => void>>();

  isHeld(key: string): boolean {
    return (this.#counts.get(key) ?? 0) > 0;
  }

  /** Holds the clock of `key` until the returned function is called (once). */
  hold(key: string): () => void {
    const before = this.#counts.get(key) ?? 0;
    this.#counts.set(key, before + 1);
    if (before === 0) this.#notify(key, true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#counts.get(key) ?? 1) - 1;
      if (left > 0) {
        this.#counts.set(key, left);
        return;
      }
      this.#counts.delete(key);
      this.#notify(key, false);
    };
  }

  /** Calls `listener` when the clock of `key` stops or starts again; returns the unsubscribe. */
  watch(key: string, listener: (held: boolean) => void): () => void {
    let set = this.#watchers.get(key);
    if (!set) {
      set = new Set();
      this.#watchers.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.#watchers.get(key);
      current?.delete(listener);
      if (current?.size === 0) this.#watchers.delete(key);
    };
  }

  #notify(key: string, held: boolean): void {
    for (const listener of [...(this.#watchers.get(key) ?? [])]) listener(held);
  }
}

/**
 * A one-shot timer that can be stopped and started again; the time it was stopped does not
 * count. `fire` runs at most once.
 */
export class PausableTimer {
  readonly #fire: () => void;
  #left: number;
  #startedAt = 0;
  #timer: NodeJS.Timeout | null = null;
  #done = false;

  constructor(ms: number, fire: () => void, held = false) {
    this.#fire = fire;
    this.#left = ms;
    if (!held) this.#arm();
  }

  #arm(): void {
    if (this.#done || this.#timer !== null || !Number.isFinite(this.#left)) return;
    this.#startedAt = Date.now();
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        this.#done = true;
        this.#fire();
      },
      Math.max(0, this.#left),
    );
    this.#timer.unref();
  }

  hold(): void {
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#left -= Date.now() - this.#startedAt;
  }

  release(): void {
    this.#arm();
  }

  /** Follows a clock: stopped while it is held. */
  follow(held: boolean): void {
    if (held) this.hold();
    else this.release();
  }

  clear(): void {
    this.#done = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
