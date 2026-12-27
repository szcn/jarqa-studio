import { ConflictError } from '../errors.ts';

/** How long a `clientRequestId` of `POST /test-runs/:id/rerun` is remembered. */
export const RERUN_REQUEST_TTL_MS = 10 * 60_000;
/** Most remembered request ids; the oldest is forgotten first. */
export const RERUN_REQUESTS_KEPT = 256;

interface Remembered<T> {
  sourceRunId: string;
  at: number;
  result: Promise<T>;
}

/**
 * C-05 (K-133): one rerun per request and per source at a time.
 *
 * - A repeated `clientRequestId` (double click, network retry) gets the first request's answer:
 *   the same new run, never a second one. A failed first request is forgotten, so a retry can
 *   start for real.
 * - While a rerun of the same source is being set up by another request, or is still live
 *   (`isLive`), a new request is refused with 409: two replays of one source would write to the
 *   target twice.
 *
 * Memory only: after a restart no rerun is live, and the ids of a previous process are gone.
 */
export class RerunGate<T> {
  readonly #requests = new Map<string, Remembered<T>>();
  readonly #settingUp = new Set<string>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  run(
    sourceRunId: string,
    clientRequestId: string | undefined,
    isLive: () => boolean,
    start: () => Promise<T>,
  ): Promise<T> {
    this.#forgetOld();
    if (clientRequestId !== undefined) {
      const known = this.#requests.get(clientRequestId);
      if (known) {
        if (known.sourceRunId !== sourceRunId)
          throw new ConflictError(
            'Bu istek kimliği başka bir koşunun yeniden yürütmesi için kullanıldı',
          );
        return known.result;
      }
    }
    if (this.#settingUp.has(sourceRunId))
      throw new ConflictError('Bu koşunun yeniden yürütmesi zaten başlatılıyor');
    if (isLive())
      throw new ConflictError(
        'Bu koşunun yeniden yürütmesi hâlâ sürüyor; bitince ya da durdurulunca yeniden deneyin',
      );
    this.#settingUp.add(sourceRunId);
    const result = start().finally(() => this.#settingUp.delete(sourceRunId));
    if (clientRequestId !== undefined) {
      this.#requests.set(clientRequestId, { sourceRunId, at: this.#now(), result });
      result.catch(() => {
        if (this.#requests.get(clientRequestId)?.result === result)
          this.#requests.delete(clientRequestId);
      });
      while (this.#requests.size > RERUN_REQUESTS_KEPT) {
        const oldest = this.#requests.keys().next().value;
        if (oldest === undefined) break;
        this.#requests.delete(oldest);
      }
    }
    return result;
  }

  #forgetOld(): void {
    const limit = this.#now() - RERUN_REQUEST_TTL_MS;
    for (const [id, entry] of this.#requests) {
      if (entry.at > limit) break; // insertion order is age order
      this.#requests.delete(id);
    }
  }
}
