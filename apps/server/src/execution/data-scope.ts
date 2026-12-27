/**
 * FAZ 8 §4 (K-258): the data-scope lock. A run that may change test data (`access: 'write'`)
 * holds the lock of its scope for as long as it lives; another writer of an overlapping scope
 * waits in line (FIFO). Readers never wait and never block anybody (K-245: "yazanlar sırayla,
 * okuyanlar paralel").
 *
 * Overlap follows `dataScopeKey()`: same environment and the same account. An unknown account
 * (`null`, key `<env>::*`) stands for the whole environment, so it overlaps every account of it
 * (the most cautious lock, as the contract says).
 *
 * Why readers do not wait for writers: the contract orders writers only (`GraphEdge` kind
 * `data_scope` links two writing tasks). A check that must see a writer's result depends on it
 * (`dependsOn`); an independent read-only validation runs beside it on purpose (§4).
 *
 * Holders are strings chosen by the caller. The graph scheduler (package A) may take the lock
 * for a task before it starts the task's agent (`task:<graphId>/<taskId>`); the run the task
 * opens then takes the same lock again under the same holder, which is re-entrant (counted).
 * Memory only: a restart ends every run, so no lock outlives its process.
 */
import { dataScopeKey } from '@studio/contracts';
import type { RunDataScope } from '@studio/contracts';

export interface DataScopeHold {
  key: string;
  holder: string;
  environmentId: string;
  account: string | null;
}

interface Held extends DataScopeHold {
  count: number;
}

interface Waiter {
  scope: RunDataScope;
  holder: string;
  resolve(): void;
  reject(err: Error): void;
  cleanup(): void;
}

/** Thrown to a waiter whose signal fired or whose holder was cancelled. */
export class DataScopeWaitAborted extends Error {
  override name = 'AbortError';
}

/** The graph task's holder name (also what the scheduler uses when it takes the lock first). */
export function graphTaskHolder(graphId: string, graphTaskId: string): string {
  return `task:${graphId}/${graphTaskId}`;
}

/**
 * Whether two scopes touch the same data: the same environment and the same account, an unknown
 * account (`null`) being the whole environment. The ONE comparison of the engine's lock and the
 * graph scheduler's ordering (#423, K-291): they never disagree about who waits.
 */
export function scopesOverlap(
  a: { environmentId: string; account: string | null },
  b: { environmentId: string; account: string | null },
): boolean {
  return (
    a.environmentId === b.environmentId &&
    (a.account === null || b.account === null || a.account === b.account)
  );
}

const overlaps = scopesOverlap;

export class DataScopeLocks {
  readonly #held: Held[] = [];
  readonly #waiting: Waiter[] = [];

  /** Who holds a writer lock that `scope` would have to wait for (another holder); null: free. */
  blocker(scope: RunDataScope, holder: string): DataScopeHold | null {
    if (scope.access === 'read') return null;
    const found = this.#held.find((h) => h.holder !== holder && overlaps(h, scope));
    return found ? { ...found } : null;
  }

  /**
   * Takes the lock now when nothing overlapping is held and nobody waits ahead for an overlapping
   * scope; otherwise returns false and takes nothing. Readers always succeed (nothing is held).
   */
  tryAcquire(scope: RunDataScope, holder: string): boolean {
    if (scope.access === 'read') return true;
    const own = this.#own(scope, holder);
    if (own) {
      own.count += 1;
      return true;
    }
    if (this.blocker(scope, holder) !== null) return false;
    if (this.#waiting.some((w) => w.holder !== holder && overlaps(w.scope, scope))) return false;
    this.#held.push({
      key: dataScopeKey(scope),
      holder,
      environmentId: scope.environmentId,
      account: scope.account,
      count: 1,
    });
    return true;
  }

  /** Waits (in arrival order) until the lock is taken. Rejects when `signal` fires first. */
  acquire(scope: RunDataScope, holder: string, signal?: AbortSignal): Promise<void> {
    if (this.tryAcquire(scope, holder)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new DataScopeWaitAborted('Bekleme iptal edildi.'));
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.#drop(waiter);
        reject(new DataScopeWaitAborted('Veri kapsamı kilidi beklenirken iptal edildi.'));
      };
      const waiter: Waiter = {
        scope,
        holder,
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  /** Gives back one hold of `holder` on `scope` (readers hold nothing). */
  release(scope: RunDataScope, holder: string): void {
    if (scope.access === 'read') return;
    const own = this.#own(scope, holder);
    if (!own) return;
    own.count -= 1;
    if (own.count > 0) return;
    this.#held.splice(this.#held.indexOf(own), 1);
    this.#wake();
  }

  /** Waits of the matching holders end at once (cascading cancel). Returns how many. */
  rejectWaiters(match: (holder: string) => boolean): number {
    let dropped = 0;
    for (const waiter of [...this.#waiting])
      if (match(waiter.holder)) {
        this.#drop(waiter);
        waiter.reject(new DataScopeWaitAborted('Üst iş iptal edildi.'));
        dropped += 1;
      }
    if (dropped > 0) this.#wake();
    return dropped;
  }

  /** Every hold and every wait of the matching holders ends (cascading cancel). */
  dropHolders(match: (holder: string) => boolean): number {
    let dropped = this.rejectWaiters(match);
    for (const held of [...this.#held])
      if (match(held.holder)) {
        this.#held.splice(this.#held.indexOf(held), 1);
        dropped += 1;
      }
    this.#wake();
    return dropped;
  }

  /** Holds and waits, for tests and the live view (no content: ids and counts). */
  snapshot(): { held: DataScopeHold[]; waiting: { key: string; holder: string }[] } {
    return {
      held: this.#held.map(({ key, holder, environmentId, account }) => ({
        key,
        holder,
        environmentId,
        account,
      })),
      waiting: this.#waiting.map((w) => ({ key: dataScopeKey(w.scope), holder: w.holder })),
    };
  }

  #own(scope: RunDataScope, holder: string): Held | undefined {
    return this.#held.find(
      (h) =>
        h.holder === holder &&
        h.environmentId === scope.environmentId &&
        h.account === scope.account,
    );
  }

  #drop(waiter: Waiter): void {
    const at = this.#waiting.indexOf(waiter);
    if (at >= 0) this.#waiting.splice(at, 1);
    waiter.cleanup();
  }

  /** Lets in, in arrival order, every waiter that no longer overlaps a hold or an earlier waiter. */
  #wake(): void {
    const ahead: Waiter[] = [];
    for (const waiter of [...this.#waiting]) {
      const blocked =
        this.blocker(waiter.scope, waiter.holder) !== null ||
        ahead.some((w) => w.holder !== waiter.holder && overlaps(w.scope, waiter.scope));
      if (blocked) {
        ahead.push(waiter);
        continue;
      }
      this.#drop(waiter);
      const own = this.#own(waiter.scope, waiter.holder);
      if (own) own.count += 1;
      else
        this.#held.push({
          key: dataScopeKey(waiter.scope),
          holder: waiter.holder,
          environmentId: waiter.scope.environmentId,
          account: waiter.scope.account,
          count: 1,
        });
      waiter.resolve();
    }
  }
}
