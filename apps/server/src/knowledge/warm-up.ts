/**
 * K-394: one throw-away search right after the start.
 *
 * On the shared installation the first search after a start took over 30 s and the same question
 * 11 s right after it (the cause is on the knowledge service's side: a model loaded on first
 * use, or a cold disk). So that the first person who asks does not pay for it, Studio asks one
 * bank one fixed word in the background.
 *
 * - The answer is thrown away. It goes through the client alone: no run, no budget, no usage or
 *   activity row, no cache entry, no stage event.
 * - Nothing waits for it: not the start, not the readiness answer, not a run.
 * - One time limit (2 min). A failure is a log line and nothing else.
 * - The log line carries the duration and the outcome; never the question or any text.
 */
import type { Logger } from '../logger.ts';
import { KnowledgeServiceError } from './hindsight.ts';

export const WARM_UP_TIMEOUT_MS = 120_000;
/** A fixed word: it only has to make the service load what a search needs. */
const WARM_UP_QUERY = 'test';

export type WarmUpResult = 'ok' | 'no_banks' | 'timeout' | 'failed';

export interface WarmUpOptions {
  /** The banks a search could ask now (names); the first one is asked. */
  banks: () => Promise<readonly string[]>;
  /** One search of one bank under the given limit; resolves the number of hits. */
  recall: (bank: string, query: string, timeoutMs: number, signal: AbortSignal) => Promise<number>;
  logger: Pick<Logger, 'info' | 'warn'>;
  clock?: () => number;
  timeoutMs?: number;
}

/** Never rejects. Resolves what happened (the tests read it; the server only logs it). */
export async function warmUpKnowledge(
  options: WarmUpOptions,
): Promise<{ result: WarmUpResult; durationMs: number }> {
  const clock = options.clock ?? Date.now;
  const limit = options.timeoutMs ?? WARM_UP_TIMEOUT_MS;
  const started = clock();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limit);
  timer.unref?.();
  let result: WarmUpResult;
  let hits: number | null = null;
  let errorCode: string | null = null;
  try {
    const bank = (await options.banks())[0];
    if (bank === undefined) result = 'no_banks';
    else {
      const work = options.recall(bank, WARM_UP_QUERY, limit, controller.signal);
      work.catch(() => {});
      hits = await Promise.race([
        work,
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener('abort', () => reject(new Error('timeout')), {
            once: true,
          }),
        ),
      ]);
      result = 'ok';
    }
  } catch (err) {
    result = timedOut ? 'timeout' : 'failed';
    // A code of ours or the error's class name; never its message (it may quote an answer).
    errorCode =
      err instanceof KnowledgeServiceError ? err.code : err instanceof Error ? err.name : 'unknown';
  } finally {
    clearTimeout(timer);
  }
  const durationMs = clock() - started;
  const line = { durationMs, result, ...(hits !== null ? { hits } : {}) };
  if (result === 'ok' || result === 'no_banks') options.logger.info(line, 'knowledge warm-up');
  else
    options.logger.warn(
      { ...line, ...(timedOut || errorCode === null ? {} : { errorCode }) },
      'knowledge warm-up',
    );
  return { result, durationMs };
}
